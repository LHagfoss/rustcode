//! Pairing challenges: one outstanding challenge with two representations.
//!
//! The QR payload carries a single-use high-entropy credential; manual
//! pairing uses the advertised address plus a short code. Both belong to the
//! same challenge: they share its lifetime and attempt budget and are
//! consumed together. Only digests are kept after the offer is handed out.
//!
//! A challenge can also be bound to one connection request
//! ([`super::connect`]): the host's owner accepted a device that asked to
//! connect, and only that device's socket may redeem the code shown for it.
//!
//! A connect code ([`PairingState::issue_machine`]) lives in a slot of its
//! own next to the challenge, so creating one never replaces a code a phone
//! or an accepted computer is about to type, and showing a QR code never
//! destroys a connect code. Both share the host-wide failure budget.
//!
//! The state is plain data behind the gateway's one state lock, so redeeming
//! is atomic: two sockets racing on one challenge cannot both win. Time is
//! passed in, which keeps expiry and rate limits testable without sleeping.

use super::address::AdvertisedAddress;
use super::handshake::{HANDSHAKE_PROTOCOL_VERSION, PairingMethod, Secret};
use base64::Engine as _;
use rand::RngExt as _;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// How long a challenge can be redeemed.
pub const CHALLENGE_LIFETIME: Duration = Duration::from_secs(120);

/// Wrong secrets a single challenge tolerates before it is destroyed.
pub const ATTEMPTS_PER_CHALLENGE: u8 = 5;

/// Failed pairing attempts the whole host tolerates per window, counted
/// across every connection and every challenge.
pub const HOST_FAILURE_LIMIT: usize = 10;
pub const HOST_FAILURE_WINDOW: Duration = Duration::from_secs(300);

/// Digits of the manual code, without the separator.
pub const CODE_DIGITS: usize = 8;

/// How long a connect code can be redeemed.
pub const MACHINE_OFFER_LIFETIME: Duration = Duration::from_secs(600);

/// Random bits in a connect code's short secret: what the short form has room
/// for next to an IPv4 address. Five tries per code and the host-wide lockout
/// make it unguessable in practice; the long form's credential has 256 bits.
pub const MACHINE_SHORT_SECRET_BITS: u32 = 44;

/// A freshly issued connect code's secrets, the only place they exist in the
/// clear. Either one redeems the code.
#[derive(Debug, Clone)]
pub struct MachineSecrets {
    /// [`MACHINE_SHORT_SECRET_BITS`] random bits, as lowercase hex: what the
    /// short code carries and what a device presents for it.
    pub short: Secret,
    /// 256 random bits, base64url: what the long form carries.
    pub credential: Secret,
    pub lifetime: Duration,
    /// Numbers connect codes from 1, apart from the challenges.
    pub serial: u64,
}

/// The canonical text of a short secret: zero-padded lowercase hex, so both
/// ends digest the same bytes.
pub fn short_secret_text(value: u64) -> String {
    let width = MACHINE_SHORT_SECRET_BITS.div_ceil(4) as usize;
    format!("{value:0width$x}")
}

/// A freshly issued challenge. The only place the secrets exist in the clear.
#[derive(Debug, Clone)]
pub struct PairingOffer {
    /// 256 random bits, base64url. Goes into the QR payload.
    pub credential: Secret,
    /// Eight digits, formatted `1234-5678`, typed next to the address.
    pub code: Secret,
    pub lifetime: Duration,
}

/// What the QR code encodes. Compact JSON; see [`qr_payload`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct QrPayload {
    pub protocol_version: u32,
    /// `host:port` of the WebSocket listener, never an unspecified address.
    pub address: String,
    pub gateway_id: String,
    pub credential: Secret,
    /// The host's own name, for display; cut to keep the code scannable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_name: Option<String>,
    /// Other `host:port` addresses the same listener answers on, best first,
    /// for a device that cannot reach `address` (say, a phone on the LAN
    /// without the mesh VPN `address` belongs to). Same gateway, same
    /// credential; try `address` first. Empty, and left out, when the
    /// listener is bound to one address.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alternates: Vec<String>,
    /// The gateway's X25519 key for sealed connections, unpadded base64url.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_key: Option<String>,
    /// Optional relay route for this gateway. Use the HTTP entry for
    /// `rustcode-relay://host:port` or the Connect WebSocket protocol for
    /// `rustcode-connect://connect.rustcode.download`. Ignore unknown schemes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    /// Temporary Ed25519 seed for opening a Connect pipe during this pairing only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_invite: Option<Secret>,
}

/// Longest host name the QR payload carries.
pub const QR_HOST_NAME_CHARS: usize = 24;

/// The exact string a pairing QR code encodes; [`super::qr`] draws it.
pub fn qr_payload(
    address: &AdvertisedAddress,
    gateway_id: &str,
    credential: &Secret,
    host_name: Option<&str>,
    alternates: &[String],
) -> String {
    serde_json::to_string(&QrPayload {
        protocol_version: HANDSHAKE_PROTOCOL_VERSION,
        address: address.to_string(),
        gateway_id: gateway_id.to_string(),
        credential: credential.clone(),
        host_name: host_name.map(|name| name.chars().take(QR_HOST_NAME_CHARS).collect()),
        alternates: alternates.to_vec(),
        sealed_key: None,
        relay: None,
        connect_invite: None,
    })
    .expect("QR payload always serializes")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingError {
    /// Wrong, expired, exhausted, already used, or no challenge at all.
    Failed,
    /// The host-wide failure budget is spent. Nothing was compared.
    RateLimited { retry_after: Duration },
}

/// How a challenge ended before its lifetime ran out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChallengeEnd {
    /// A device paired with it.
    Paired,
    /// Every wrong code it tolerates was used.
    UsedUp,
}

struct Challenge {
    connect_key: Option<String>,
    serial: u64,
    credential_digest: [u8; 32],
    code_digest: [u8; 32],
    expires_at: Instant,
    attempts_left: u8,
    /// The connection request this challenge was issued for; only that
    /// request's socket may redeem it. `None` for a challenge any device
    /// may redeem (the QR code and the code next to it).
    bound_to: Option<String>,
}

struct MachineOffer {
    connect_key: Option<String>,
    serial: u64,
    short_digest: [u8; 32],
    credential_digest: [u8; 32],
    expires_at: Instant,
    attempts_left: u8,
}

#[derive(Default)]
pub struct PairingState {
    challenge: Option<Challenge>,
    /// The open connect code, apart from the challenge.
    machine: Option<MachineOffer>,
    /// Serial of the last connect code issued.
    machine_issued: u64,
    /// The last connect code that ended early, and how.
    machine_ended: Option<(u64, ChallengeEnd)>,
    /// Serial of the last challenge issued; challenges are numbered from 1.
    issued: u64,
    /// The last challenge that ended early, and how.
    ended: Option<(u64, ChallengeEnd)>,
    /// Times of recent failed attempts, oldest first; at most `HOST_FAILURE_LIMIT`.
    failures: VecDeque<Instant>,
}

impl PairingState {
    /// Issue a challenge, replacing any outstanding one. Only the local owner
    /// can reach this (through the private control socket), so a network peer
    /// cannot refill its own attempt budget.
    pub fn issue(&mut self, now: Instant) -> PairingOffer {
        self.issue_bound(now, None)
    }

    /// [`Self::issue`] for one connection request: only a redeem that names
    /// `request` can use it.
    pub fn issue_bound(&mut self, now: Instant, request: Option<String>) -> PairingOffer {
        let mut bytes = [0u8; 32];
        rand::rng().fill(&mut bytes);
        let credential = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let number = rand::rng().random_range(0..10u32.pow(CODE_DIGITS as u32));
        let digits = format!("{number:0width$}", width = CODE_DIGITS);
        self.issued += 1;
        self.challenge = Some(Challenge {
            connect_key: None,
            serial: self.issued,
            credential_digest: digest(credential.as_bytes()),
            code_digest: digest(digits.as_bytes()),
            expires_at: now + CHALLENGE_LIFETIME,
            attempts_left: ATTEMPTS_PER_CHALLENGE,
            bound_to: request,
        });
        PairingOffer {
            credential: Secret::new(credential),
            code: Secret::new(format!("{}-{}", &digits[..4], &digits[4..])),
            lifetime: CHALLENGE_LIFETIME,
        }
    }

    pub(super) fn connect_invite(&mut self) -> Option<String> {
        let challenge = self.challenge.as_mut().filter(|c| c.bound_to.is_none())?;
        Self::invite(&mut challenge.connect_key)
    }

    pub(super) fn machine_invite(&mut self) -> Option<Secret> {
        Self::invite(&mut self.machine.as_mut()?.connect_key).map(Secret::new)
    }

    pub(super) fn machine_key(&self, now: Instant) -> Option<&str> {
        self.open_machine(now)?;
        self.machine.as_ref()?.connect_key.as_deref()
    }

    fn invite(public: &mut Option<String>) -> Option<String> {
        use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair as _};
        let seed: [u8; 32] = rand::random();
        let key = Ed25519KeyPair::from_seed_unchecked(&seed).ok()?;
        let encoding = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        *public = Some(encoding.encode(key.public_key().as_ref()));
        Some(encoding.encode(seed))
    }

    pub(super) fn connect_key(&self, now: Instant) -> Option<&str> {
        self.challenge
            .as_ref()
            .filter(|_| self.is_open(now))?
            .connect_key
            .as_deref()
    }

    /// Whether a challenge could still be redeemed at `now`.
    pub fn is_open(&self, now: Instant) -> bool {
        self.challenge
            .as_ref()
            .is_some_and(|challenge| now < challenge.expires_at && challenge.attempts_left > 0)
    }

    /// Serial of the open challenge, if there is one. It tells a watcher
    /// whether the challenge it showed is still the open one.
    pub fn open_serial(&self, now: Instant) -> Option<u64> {
        self.challenge
            .as_ref()
            .filter(|_| self.is_open(now))
            .map(|challenge| challenge.serial)
    }

    /// Serial of the most recently issued challenge, open or not.
    pub fn last_serial(&self) -> Option<u64> {
        (self.issued > 0).then_some(self.issued)
    }

    /// The last challenge that ended before it expired, and how.
    pub fn last_ended(&self) -> Option<(u64, ChallengeEnd)> {
        self.ended
    }

    /// Lifetime and wrong attempts left of the open challenge, if there is one.
    pub fn open_challenge(&self, now: Instant) -> Option<(Duration, u8)> {
        let challenge = self.challenge.as_ref().filter(|_| self.is_open(now))?;
        Some((
            challenge.expires_at.duration_since(now),
            challenge.attempts_left,
        ))
    }

    /// The connection request the open challenge is bound to, if any.
    pub fn bound_request(&self, now: Instant) -> Option<&str> {
        self.challenge
            .as_ref()
            .filter(|_| self.is_open(now))
            .and_then(|challenge| challenge.bound_to.as_deref())
    }

    /// Destroy the challenge bound to `request`, if it is the outstanding
    /// one: the socket that could redeem it is gone. Not an early end a
    /// watcher is told about; it is as if it expired.
    pub fn withdraw_bound(&mut self, request: &str) {
        if self
            .challenge
            .as_ref()
            .is_some_and(|challenge| challenge.bound_to.as_deref() == Some(request))
        {
            self.challenge = None;
        }
    }

    /// Issue a connect code, replacing an open one but never the challenge.
    /// Only the local owner reaches this, as with [`Self::issue`].
    pub fn issue_machine(&mut self, now: Instant) -> MachineSecrets {
        let short =
            short_secret_text(rand::rng().random_range(0..1u64 << MACHINE_SHORT_SECRET_BITS));
        let mut bytes = [0u8; 32];
        rand::rng().fill(&mut bytes);
        let credential = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        self.machine_issued += 1;
        self.machine = Some(MachineOffer {
            connect_key: None,
            serial: self.machine_issued,
            short_digest: digest(short.as_bytes()),
            credential_digest: digest(credential.as_bytes()),
            expires_at: now + MACHINE_OFFER_LIFETIME,
            attempts_left: ATTEMPTS_PER_CHALLENGE,
        });
        MachineSecrets {
            short: Secret::new(short),
            credential: Secret::new(credential),
            lifetime: MACHINE_OFFER_LIFETIME,
            serial: self.machine_issued,
        }
    }

    /// The open connect code's serial, lifetime left and wrong tries left.
    pub fn open_machine(&self, now: Instant) -> Option<(u64, Duration, u8)> {
        self.machine
            .as_ref()
            .filter(|offer| now < offer.expires_at && offer.attempts_left > 0)
            .map(|offer| {
                (
                    offer.serial,
                    offer.expires_at.duration_since(now),
                    offer.attempts_left,
                )
            })
    }

    /// The last connect code that ended before it expired, and how.
    pub fn machine_ended(&self) -> Option<(u64, ChallengeEnd)> {
        self.machine_ended
    }

    /// Withdraw the open connect code, as its owner does with *Cancel*.
    /// Returns whether one was open.
    pub fn withdraw_machine(&mut self, now: Instant) -> bool {
        let open = self.open_machine(now).is_some();
        self.machine = None;
        open
    }

    /// Redeem the open connect code with either of its secrets. Success
    /// destroys it; so do five wrong tries. Every failure counts against the
    /// host, as a wrong challenge code does.
    fn redeem_machine(&mut self, now: Instant, presented: &str) -> Result<(), PairingError> {
        if self.open_machine(now).is_none() {
            self.machine = None;
            return Err(self.fail(now));
        }
        let offer = self.machine.as_mut().expect("connect code is open");
        offer.attempts_left -= 1;
        let presented = digest(presented.trim().as_bytes());
        // Both compared, always: which form was presented is not observable.
        let short = constant_time_eq(&presented, &offer.short_digest);
        let long = constant_time_eq(&presented, &offer.credential_digest);
        if short | long {
            self.machine_ended = Some((offer.serial, ChallengeEnd::Paired));
            self.machine = None;
            return Ok(());
        }
        if offer.attempts_left == 0 {
            self.machine_ended = Some((offer.serial, ChallengeEnd::UsedUp));
            self.machine = None;
        }
        Err(self.fail(now))
    }

    /// Remaining lockout, if too many attempts failed on this host.
    pub fn lockout(&mut self, now: Instant) -> Option<Duration> {
        self.locked_for(now)
    }

    /// Try to redeem the outstanding challenge. Success destroys it, and with
    /// it both representations.
    pub fn redeem(
        &mut self,
        now: Instant,
        method: PairingMethod,
        presented: &str,
    ) -> Result<(), PairingError> {
        self.redeem_as(now, None, method, presented)
    }

    /// [`Self::redeem`] from the socket of connection request `request`
    /// (`None` for any other socket). A challenge bound to another request,
    /// or to none when one is named, fails like a wrong secret. Since the
    /// caller cannot attempt this challenge, it spends neither the challenge's
    /// attempts nor the host-wide code-entry budget.
    pub fn redeem_as(
        &mut self,
        now: Instant,
        request: Option<&str>,
        method: PairingMethod,
        presented: &str,
    ) -> Result<(), PairingError> {
        // Fail closed while rate limited: not even a correct secret is
        // compared, so a locked-out guesser learns nothing.
        if let Some(retry_after) = self.locked_for(now) {
            return Err(PairingError::RateLimited { retry_after });
        }
        if method == PairingMethod::Machine {
            // A connect code is never bound to a request socket.
            if request.is_some() {
                return Err(PairingError::Failed);
            }
            return self.redeem_machine(now, presented);
        }
        if !self.is_open(now) {
            self.challenge = None;
            return Err(self.fail(now));
        }
        if self
            .challenge
            .as_ref()
            .is_some_and(|challenge| challenge.bound_to.as_deref() != request)
        {
            return Err(PairingError::Failed);
        }
        let challenge = self.challenge.as_mut().expect("challenge is open");
        // Spend the attempt before comparing so a failure cannot be retried free.
        challenge.attempts_left -= 1;
        let matches = match method {
            PairingMethod::Credential => {
                constant_time_eq(&digest(presented.as_bytes()), &challenge.credential_digest)
            }
            PairingMethod::Code => constant_time_eq(
                &digest(normalize_code(presented).as_bytes()),
                &challenge.code_digest,
            ),
            PairingMethod::Machine => unreachable!("a connect code is redeemed above"),
        };
        if matches {
            self.ended = Some((challenge.serial, ChallengeEnd::Paired));
            self.challenge = None;
            return Ok(());
        }
        if challenge.attempts_left == 0 {
            self.ended = Some((challenge.serial, ChallengeEnd::UsedUp));
            self.challenge = None;
        }
        Err(self.fail(now))
    }

    fn fail(&mut self, now: Instant) -> PairingError {
        self.prune(now);
        if self.failures.len() == HOST_FAILURE_LIMIT {
            self.failures.pop_front();
        }
        self.failures.push_back(now);
        PairingError::Failed
    }

    fn prune(&mut self, now: Instant) {
        while self
            .failures
            .front()
            .is_some_and(|failed| now.duration_since(*failed) >= HOST_FAILURE_WINDOW)
        {
            self.failures.pop_front();
        }
    }

    /// Remaining lockout, if the failure budget for the current window is spent.
    fn locked_for(&mut self, now: Instant) -> Option<Duration> {
        self.prune(now);
        if self.failures.len() < HOST_FAILURE_LIMIT {
            return None;
        }
        let oldest = *self.failures.front()?;
        Some(HOST_FAILURE_WINDOW.saturating_sub(now.duration_since(oldest)))
    }
}

/// Accept the code as displayed (`1234-5678`) or typed without the separator.
fn normalize_code(presented: &str) -> String {
    presented
        .chars()
        .filter(|c| !matches!(c, '-' | ' '))
        .collect()
}

pub(super) fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Compare two digests without returning early on the first difference.
/// Inputs are fixed-length digests, so neither length nor a matching prefix
/// of the presented secret is observable.
pub(super) fn constant_time_eq(left: &[u8; 32], right: &[u8; 32]) -> bool {
    let mut difference = 0u8;
    for (a, b) in left.iter().zip(right) {
        difference |= a ^ b;
    }
    std::hint::black_box(difference) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wrong_code(state: &mut PairingState, now: Instant) -> Result<(), PairingError> {
        state.redeem(now, PairingMethod::Code, "not-the-code")
    }

    #[test]
    fn offer_has_a_high_entropy_credential_and_a_short_code() {
        let mut state = PairingState::default();
        let now = Instant::now();
        let first = state.issue(now);
        let second = state.issue(now);
        // 32 random bytes, base64url without padding.
        assert_eq!(first.credential.expose().len(), 43);
        assert_ne!(first.credential, second.credential);
        let code = first.code.expose();
        assert_eq!(code.len(), 9);
        assert_eq!(code.as_bytes()[4], b'-');
        assert!(code.chars().filter(char::is_ascii_digit).count() == 8);
        assert_eq!(first.lifetime, Duration::from_secs(120));
    }

    #[test]
    fn the_open_challenge_and_the_lockout_are_reported_without_secrets() {
        let mut state = PairingState::default();
        let now = Instant::now();
        assert_eq!(state.open_challenge(now), None);
        state.issue(now);
        assert_eq!(
            state.open_challenge(now + Duration::from_secs(20)),
            Some((Duration::from_secs(100), ATTEMPTS_PER_CHALLENGE))
        );
        let _ = wrong_code(&mut state, now);
        assert_eq!(
            state.open_challenge(now).map(|(_, attempts)| attempts),
            Some(ATTEMPTS_PER_CHALLENGE - 1)
        );
        assert_eq!(state.open_challenge(now + CHALLENGE_LIFETIME), None);
        assert_eq!(state.lockout(now), None);
        for _ in 1..HOST_FAILURE_LIMIT {
            let _ = wrong_code(&mut state, now);
        }
        assert_eq!(state.lockout(now), Some(HOST_FAILURE_WINDOW));
        assert_eq!(state.lockout(now + HOST_FAILURE_WINDOW), None);
    }

    #[test]
    fn challenges_are_numbered_and_say_how_they_ended() {
        let mut state = PairingState::default();
        let now = Instant::now();
        assert_eq!((state.open_serial(now), state.last_serial()), (None, None));
        let first = state.issue(now);
        assert_eq!(state.open_serial(now), Some(1));
        state
            .redeem(now, PairingMethod::Code, first.code.expose())
            .unwrap();
        assert_eq!(state.open_serial(now), None);
        assert_eq!(state.last_ended(), Some((1, ChallengeEnd::Paired)));

        state.issue(now);
        assert_eq!(state.open_serial(now), Some(2));
        for _ in 0..ATTEMPTS_PER_CHALLENGE {
            let _ = wrong_code(&mut state, now);
        }
        assert_eq!(state.last_ended(), Some((2, ChallengeEnd::UsedUp)));

        // Expiry is not an early end: the serial stays the last one issued.
        state.issue(now);
        assert_eq!(state.open_serial(now + CHALLENGE_LIFETIME), None);
        assert_eq!(state.last_serial(), Some(3));
        assert_eq!(state.last_ended(), Some((2, ChallengeEnd::UsedUp)));
    }

    #[test]
    fn either_representation_pairs_once_and_consumes_both() {
        let now = Instant::now();
        for method in [PairingMethod::Credential, PairingMethod::Code] {
            let mut state = PairingState::default();
            let offer = state.issue(now);
            let secret = match method {
                PairingMethod::Credential => offer.credential.expose(),
                PairingMethod::Code => offer.code.expose(),
                PairingMethod::Machine => unreachable!(),
            };
            assert_eq!(state.redeem(now, method, secret), Ok(()));
            assert!(!state.is_open(now));
            // Replay of the used representation, and use of the other one.
            assert_eq!(
                state.redeem(now, PairingMethod::Credential, offer.credential.expose()),
                Err(PairingError::Failed)
            );
            assert_eq!(
                state.redeem(now, PairingMethod::Code, offer.code.expose()),
                Err(PairingError::Failed)
            );
        }
    }

    #[test]
    fn code_is_accepted_with_or_without_its_separator() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue(now);
        let bare = offer.code.expose().replace('-', "");
        assert_eq!(state.redeem(now, PairingMethod::Code, &bare), Ok(()));
    }

    #[test]
    fn a_secret_is_only_valid_for_its_own_method() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue(now);
        assert_eq!(
            state.redeem(now, PairingMethod::Credential, offer.code.expose()),
            Err(PairingError::Failed)
        );
        assert_eq!(
            state.redeem(now, PairingMethod::Code, offer.credential.expose()),
            Err(PairingError::Failed)
        );
    }

    #[test]
    fn challenge_expires_after_two_minutes() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue(now);
        let just_before = now + CHALLENGE_LIFETIME - Duration::from_millis(1);
        assert!(state.is_open(just_before));
        let at_expiry = now + CHALLENGE_LIFETIME;
        assert!(!state.is_open(at_expiry));
        assert_eq!(
            state.redeem(
                at_expiry,
                PairingMethod::Credential,
                offer.credential.expose()
            ),
            Err(PairingError::Failed)
        );
        // Expiry destroyed it; a rewound clock cannot bring it back.
        assert!(!state.is_open(now));
    }

    #[test]
    fn five_wrong_attempts_destroy_the_challenge() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue(now);
        for _ in 0..ATTEMPTS_PER_CHALLENGE {
            assert!(state.is_open(now));
            assert_eq!(wrong_code(&mut state, now), Err(PairingError::Failed));
        }
        assert!(!state.is_open(now));
        // The right secret, on either representation, is now worthless.
        assert_eq!(
            state.redeem(now, PairingMethod::Code, offer.code.expose()),
            Err(PairingError::Failed)
        );
        assert_eq!(
            state.redeem(now, PairingMethod::Credential, offer.credential.expose()),
            Err(PairingError::Failed)
        );
    }

    #[test]
    fn attempts_are_shared_between_both_representations() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue(now);
        for attempt in 0..ATTEMPTS_PER_CHALLENGE {
            let method = if attempt % 2 == 0 {
                PairingMethod::Code
            } else {
                PairingMethod::Credential
            };
            assert_eq!(
                state.redeem(now, method, "wrong"),
                Err(PairingError::Failed)
            );
        }
        assert_eq!(
            state.redeem(now, PairingMethod::Credential, offer.credential.expose()),
            Err(PairingError::Failed)
        );
    }

    #[test]
    fn host_wide_limit_survives_new_challenges_and_blocks_correct_secrets() {
        let start = Instant::now();
        let mut state = PairingState::default();
        // Two fresh challenges, each burned by five wrong guesses.
        for _ in 0..2 {
            state.issue(start);
            for _ in 0..ATTEMPTS_PER_CHALLENGE {
                assert_eq!(wrong_code(&mut state, start), Err(PairingError::Failed));
            }
        }
        // A third challenge is issued, but the host is locked out: even the
        // correct code is refused, and refusing does not consume the challenge.
        let offer = state.issue(start);
        let locked = state.redeem(start, PairingMethod::Code, offer.code.expose());
        assert_eq!(
            locked,
            Err(PairingError::RateLimited {
                retry_after: HOST_FAILURE_WINDOW
            })
        );
        assert!(state.is_open(start));
        // Hammering while locked out neither extends the lockout nor burns attempts.
        let later = start + Duration::from_secs(60);
        for _ in 0..50 {
            assert_eq!(
                wrong_code(&mut state, later),
                Err(PairingError::RateLimited {
                    retry_after: HOST_FAILURE_WINDOW - Duration::from_secs(60)
                })
            );
        }
        // Once the window has passed, a fresh challenge pairs normally.
        let after = start + HOST_FAILURE_WINDOW;
        let offer = state.issue(after);
        assert_eq!(
            state.redeem(after, PairingMethod::Code, offer.code.expose()),
            Ok(())
        );
    }

    #[test]
    fn attempts_without_a_challenge_count_against_the_host() {
        let now = Instant::now();
        let mut state = PairingState::default();
        for _ in 0..HOST_FAILURE_LIMIT {
            assert_eq!(wrong_code(&mut state, now), Err(PairingError::Failed));
        }
        assert!(matches!(
            wrong_code(&mut state, now),
            Err(PairingError::RateLimited { .. })
        ));
        assert_eq!(state.failures.len(), HOST_FAILURE_LIMIT);
    }

    #[test]
    fn a_bound_challenge_is_redeemed_only_by_its_request() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue_bound(now, Some("r1".into()));
        assert_eq!(state.bound_request(now), Some("r1"));
        // Any other socket, with the right code, fails without spending either budget.
        for request in [None, Some("r2")] {
            assert_eq!(
                state.redeem_as(now, request, PairingMethod::Code, offer.code.expose()),
                Err(PairingError::Failed)
            );
        }
        assert_eq!(
            state.open_challenge(now).map(|(_, attempts)| attempts),
            Some(ATTEMPTS_PER_CHALLENGE)
        );
        assert!(state.failures.is_empty());
        assert_eq!(
            state.redeem_as(now, Some("r1"), PairingMethod::Code, offer.code.expose()),
            Ok(())
        );
        assert_eq!(state.last_ended(), Some((1, ChallengeEnd::Paired)));
    }

    #[test]
    fn another_socket_cannot_lock_out_a_bound_code() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue_bound(now, Some("r1".into()));

        for _ in 0..HOST_FAILURE_LIMIT {
            assert_eq!(
                state.redeem_as(now, None, PairingMethod::Code, "0000-0000"),
                Err(PairingError::Failed)
            );
        }

        assert_eq!(state.lockout(now), None);
        assert_eq!(
            state.open_challenge(now).map(|(_, attempts)| attempts),
            Some(ATTEMPTS_PER_CHALLENGE)
        );
        assert_eq!(
            state.redeem_as(now, Some("r1"), PairingMethod::Code, offer.code.expose()),
            Ok(())
        );
    }

    #[test]
    fn an_unbound_challenge_is_not_redeemed_by_a_request_socket() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let offer = state.issue(now);
        assert_eq!(state.bound_request(now), None);
        assert_eq!(
            state.redeem_as(now, Some("r1"), PairingMethod::Code, offer.code.expose()),
            Err(PairingError::Failed)
        );
        assert!(state.is_open(now));
    }

    #[test]
    fn withdrawing_drops_only_the_challenge_bound_to_that_request() {
        let now = Instant::now();
        let mut state = PairingState::default();
        state.issue_bound(now, Some("r1".into()));
        state.withdraw_bound("r2");
        assert!(state.is_open(now));
        state.withdraw_bound("r1");
        assert!(!state.is_open(now));
        assert_eq!(state.last_ended(), None);
        // A desktop Pair press replaces a bound challenge with an unbound one.
        state.issue_bound(now, Some("r3".into()));
        state.issue(now);
        assert_eq!(state.bound_request(now), None);
        state.withdraw_bound("r3");
        assert!(state.is_open(now));
    }

    #[test]
    fn qr_payload_carries_version_address_identity_and_credential() {
        let address = AdvertisedAddress::new("192.168.1.20", 17879).unwrap();
        let payload = qr_payload(&address, "gateway-1", &Secret::new("cred"), None, &[]);
        assert_eq!(
            payload,
            r#"{"protocol_version":1,"address":"192.168.1.20:17879","gateway_id":"gateway-1","credential":"cred"}"#
        );
        let decoded: QrPayload = serde_json::from_str(&payload).unwrap();
        assert_eq!(decoded.credential.expose(), "cred");
        assert!(decoded.alternates.is_empty());
    }

    #[test]
    fn qr_payload_carries_alternates_after_the_address() {
        let address = AdvertisedAddress::new("100.90.16.237", 17879).unwrap();
        let alternates = [
            "192.168.31.185:17879".to_owned(),
            "[2a01:79c::1]:17879".to_owned(),
        ];
        let payload = qr_payload(
            &address,
            "gateway-1",
            &Secret::new("cred"),
            Some("studio"),
            &alternates,
        );
        assert_eq!(
            payload,
            r#"{"protocol_version":1,"address":"100.90.16.237:17879","gateway_id":"gateway-1","credential":"cred","host_name":"studio","alternates":["192.168.31.185:17879","[2a01:79c::1]:17879"]}"#
        );
        let decoded: QrPayload = serde_json::from_str(&payload).unwrap();
        assert_eq!(decoded.address, "100.90.16.237:17879");
        assert_eq!(decoded.alternates, alternates);
    }

    #[test]
    fn offer_debug_output_hides_both_secrets() {
        let mut state = PairingState::default();
        let offer = state.issue(Instant::now());
        let debug = format!("{offer:?}");
        assert!(!debug.contains(offer.credential.expose()));
        assert!(!debug.contains(offer.code.expose()));
    }

    #[test]
    fn a_connect_code_lives_beside_the_challenge() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let challenge = state.issue(now);
        let code = state.issue_machine(now);
        assert_eq!(code.serial, 1);
        assert_eq!(code.short.expose().len(), 11);
        assert_eq!(code.credential.expose().len(), 43);
        assert_eq!(code.lifetime, Duration::from_secs(600));
        // Showing a QR code again does not destroy the connect code, and a
        // new connect code does not destroy the challenge (B9).
        let challenge_again = state.issue(now);
        assert!(state.open_machine(now).is_some());
        let second = state.issue_machine(now);
        assert!(state.is_open(now));
        assert_eq!(second.serial, 2);
        // The first connect code was replaced by the second.
        assert_eq!(
            state.redeem(now, PairingMethod::Machine, code.short.expose()),
            Err(PairingError::Failed)
        );
        // The challenge's own secrets do not redeem a connect code, nor the reverse.
        assert_eq!(
            state.redeem(now, PairingMethod::Machine, challenge_again.code.expose()),
            Err(PairingError::Failed)
        );
        assert_eq!(
            state.redeem(now, PairingMethod::Code, second.short.expose()),
            Err(PairingError::Failed)
        );
        drop(challenge);
    }

    #[test]
    fn either_form_of_a_connect_code_pairs_once() {
        let now = Instant::now();
        for long in [false, true] {
            let mut state = PairingState::default();
            let code = state.issue_machine(now);
            let secret = if long {
                code.credential.expose()
            } else {
                code.short.expose()
            };
            assert_eq!(state.redeem(now, PairingMethod::Machine, secret), Ok(()));
            assert_eq!(state.machine_ended(), Some((1, ChallengeEnd::Paired)));
            assert_eq!(state.open_machine(now), None);
            // Single use: neither form works a second time.
            assert_eq!(
                state.redeem(now, PairingMethod::Machine, code.short.expose()),
                Err(PairingError::Failed)
            );
            assert_eq!(
                state.redeem(now, PairingMethod::Machine, code.credential.expose()),
                Err(PairingError::Failed)
            );
        }
    }

    #[test]
    fn a_connect_code_expires_after_ten_minutes_and_after_five_wrong_tries() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let code = state.issue_machine(now);
        let expired = now + MACHINE_OFFER_LIFETIME;
        assert!(
            state
                .open_machine(expired - Duration::from_millis(1))
                .is_some()
        );
        assert_eq!(
            state.redeem(expired, PairingMethod::Machine, code.short.expose()),
            Err(PairingError::Failed)
        );

        let code = state.issue_machine(now);
        for left in (0..ATTEMPTS_PER_CHALLENGE).rev() {
            assert_eq!(
                state.redeem(now, PairingMethod::Machine, "00000000000"),
                Err(PairingError::Failed)
            );
            assert_eq!(
                state.open_machine(now).map(|(_, _, tries)| tries),
                (left > 0).then_some(left)
            );
        }
        assert_eq!(state.machine_ended(), Some((2, ChallengeEnd::UsedUp)));
        // The right secret after the sixth try is refused: the code is gone.
        assert_eq!(
            state.redeem(now, PairingMethod::Machine, code.short.expose()),
            Err(PairingError::Failed)
        );
    }

    #[test]
    fn a_withdrawn_connect_code_is_gone_and_a_request_socket_cannot_redeem_one() {
        let now = Instant::now();
        let mut state = PairingState::default();
        let code = state.issue_machine(now);
        assert_eq!(
            state.redeem_as(now, Some("r1"), PairingMethod::Machine, code.short.expose()),
            Err(PairingError::Failed)
        );
        assert!(state.withdraw_machine(now));
        assert!(!state.withdraw_machine(now));
        assert_eq!(
            state.redeem(now, PairingMethod::Machine, code.short.expose()),
            Err(PairingError::Failed)
        );
    }

    #[test]
    fn digests_compare_in_full() {
        let a = digest(b"a");
        let mut b = a;
        assert!(constant_time_eq(&a, &b));
        b[31] ^= 1;
        assert!(!constant_time_eq(&a, &b));
    }
}
