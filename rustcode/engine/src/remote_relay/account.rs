use super::member::RelayLink;
use crate::daemon::private_files::{
    lock_private_file, owner_only, publish_private_json, read_private_json, remove_if_exists,
};
use crate::remote_gateway::{host, lifecycle::RemoteLifecycle};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Serialize, Deserialize)]
struct Pending {
    user_code: String,
    device_code: String,
    expires: i64,
    next: i64,
}
#[derive(Serialize, Deserialize)]
struct Session {
    token: String,
}
#[derive(Deserialize)]
struct Challenge {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: u64,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Exchange {
    Waiting { pending: bool, interval: u64 },
    Ready { token: String, login: String },
}
#[derive(Serialize, Deserialize)]
struct Machine {
    gateway_id: String,
    public_key: String,
    name: String,
    online: bool,
}
#[derive(Serialize, Deserialize)]
struct Roster {
    login: String,
    machines: Vec<Machine>,
}
#[derive(Deserialize)]
struct Identity {
    gateway_id: String,
}
#[derive(Deserialize)]
struct Logout {
    ok: bool,
}

pub struct Account<'a> {
    root: &'a Path,
    dir: PathBuf,
    _lock: fs::File,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

async fn post<T: DeserializeOwned>(
    endpoint: &str,
    session: Option<&Session>,
    body: Value,
) -> Result<T> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| anyhow::anyhow!("Cannot initialize Connect"))?;
    let mut request = client
        .post(format!("https://connect.rustcode.download/v2/{endpoint}"))
        .json(&body);
    if let Some(s) = session {
        request = request.bearer_auth(&s.token);
    }
    let response = request
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("Cannot reach RustCode Connect"))?;
    match response.status().as_u16() {
        200..=299 => response
            .json()
            .await
            .map_err(|_| anyhow::anyhow!("Invalid Connect response")),
        401 => bail!("Connect session expired. Run rc connect logout, then rc connect login"),
        404 | 503 => bail!("Connect accounts are unavailable or disabled"),
        429 => bail!("Connect rate limit reached. Try again later"),
        code => bail!("Connect {endpoint} failed (HTTP {code})"),
    }
}

impl<'a> Account<'a> {
    pub fn open(root: &'a Path) -> Result<Self> {
        let dir = root.join("connect-v2");
        let lock = lock_private_file(&dir, "lock", "Connect")?;
        Ok(Self {
            root,
            dir,
            _lock: lock,
        })
    }
    fn read<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let path = self.dir.join(name);
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        ensure!(
            meta.is_file() && owner_only(&meta),
            "Connect requires owner-only files"
        );
        read_private_json(&path, 16384)
            .map(Some)
            .map_err(|_| anyhow::anyhow!("Unreadable Connect state. Run rc connect logout"))
    }
    fn local_id(&self) -> Option<String> {
        let path = RemoteLifecycle::new(self.root).identity_path();
        read_private_json::<Identity>(&path, 4096)
            .ok()
            .map(|id| id.gateway_id)
    }
    fn roster(&self, r: Option<Roster>) -> Result<Value> {
        let mut value = match r {
            Some(r) => serde_json::to_value(r)?,
            None => json!({"login":null,"machines":[]}),
        };
        value["local_gateway_id"] = json!(self.local_id());
        Ok(value)
    }
    pub async fn start(&self) -> Result<Value> {
        ensure!(
            self.read::<Session>("session")?.is_none(),
            "Already signed in. Run rc connect logout first"
        );
        let c: Challenge = post("login", None, json!({})).await?;
        ensure!(
            c.verification_uri == "https://github.com/login/device"
                && (1..=3600).contains(&c.expires_in)
                && !c.device_code.is_empty()
                && !c.user_code.is_empty()
                && c.user_code
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
            "Invalid Connect login challenge"
        );
        let interval = c.interval.clamp(1, c.expires_in);
        let time = now();
        publish_private_json(
            &self.dir.join("pending"),
            &Pending {
                user_code: c.user_code.clone(),
                device_code: c.device_code,
                expires: time + c.expires_in as i64,
                next: time + interval as i64,
            },
        )?;
        Ok(
            json!({"verification_uri":c.verification_uri,"user_code":c.user_code,"expires_in":c.expires_in,"interval":interval}),
        )
    }
    pub async fn poll(&self, user_code: &str) -> Result<Value> {
        let path = self.dir.join("pending");
        let mut p: Pending = self
            .read("pending")?
            .context("Run rc connect login --start first")?;
        ensure!(
            p.user_code == user_code,
            "This login was replaced. Start again"
        );
        let time = now();
        if time >= p.expires {
            remove_if_exists(&path)?;
            bail!("Connect login expired. Start again")
        }
        if time < p.next {
            return Ok(json!({"pending":true,"interval":p.next-time}));
        }
        match post("token", None, json!({"device_code":p.device_code})).await? {
            Exchange::Waiting { pending, interval } => {
                ensure!(pending, "Invalid Connect login response");
                let interval = interval.clamp(1, 3600).min((p.expires - time) as u64);
                p.next = time + interval as i64;
                publish_private_json(&path, &p)?;
                Ok(json!({"pending":true,"interval":interval}))
            }
            Exchange::Ready { token, login } => {
                ensure!(
                    !token.is_empty() && !login.is_empty(),
                    "Invalid Connect session"
                );
                remove_if_exists(&path)?;
                publish_private_json(&self.dir.join("session"), &Session { token })?;
                Ok(json!({"login":login}))
            }
        }
    }
    pub async fn status(&self) -> Result<Value> {
        let Some(s) = self.read("session")? else {
            return self.roster(None);
        };
        self.roster(Some(post("machines", Some(&s), json!({})).await?))
    }
    fn leave(&self) -> Result<()> {
        if RelayLink::load(self.root)?.is_some_and(|l| l.is_connect()) {
            RelayLink::leave(self.root)?;
        }
        Ok(())
    }
    pub async fn publish(&self, name: &str) -> Result<Value> {
        ensure!(
            !name.trim().is_empty() && !name.chars().any(char::is_control),
            "Provide a machine name"
        );
        let session: Session = self
            .read("session")?
            .context("Run rc connect login first")?;
        let previous = RelayLink::load(self.root).context("Cannot read local relay settings")?;
        ensure!(
            previous.as_ref().is_none_or(RelayLink::is_connect),
            "Already using another relay. Check rc machines relay status"
        );
        let link = RelayLink::enable_connect(self.root).context("Cannot enable Connect relay")?;
        let result = async {
            let public_key = link.public_key()?;
            let gateway_id =
                if let Some(reg) = RemoteLifecycle::new(self.root).running_registration() {
                    reg.gateway_id
                } else {
                    host::request_start(self.root)?;
                    let status = host::start(self.root).await;
                    host::clear_start_request(self.root);
                    status.context("Cannot start remote access")?.gateway_id
                };
            let r = post(
                "publish",
                Some(&session),
                json!({"gateway_id":gateway_id,"public_key":public_key,"name":name}),
            )
            .await?;
            self.roster(Some(r))
        }
        .await;
        if result.is_err() && previous.is_none() {
            self.leave()
                .context("Cannot remove local Connect relay. Check rc machines relay status")?;
        }
        result.context(
            "Publishing failed. Remote access may still be running. Check rc remote status",
        )
    }
    pub async fn unpublish(&self, id: &str) -> Result<Value> {
        let session: Session = self
            .read("session")?
            .context("Run rc connect login first")?;
        let result = post("unpublish", Some(&session), json!({"gateway_id":id})).await;
        if self.local_id().as_deref() == Some(id) {
            self.leave()
                .context("Cannot remove local Connect relay. Check rc machines relay status")?;
        }
        self.roster(Some(result.context(
            "Could not confirm removal from Connect. Retry unpublish",
        )?))
    }
    pub async fn logout(&self) -> Result<Value> {
        let session = self.read::<Session>("session");
        remove_if_exists(&self.dir.join("pending"))?;
        remove_if_exists(&self.dir.join("session"))?;
        let revoked = match session {
            Ok(Some(s)) => post::<Logout>("logout", Some(&s), json!({}))
                .await
                .is_ok_and(|r| r.ok),
            Ok(None) => true,
            Err(_) => false,
        };
        ensure!(
            revoked,
            "Signed out locally. Could not confirm server revocation"
        );
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn offline_state_and_expiry() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Account::open(dir.path())?;
        assert_eq!(
            a.status().await?,
            json!({"login":null,"machines":[],"local_gateway_id":null})
        );
        let path = a.dir.join("pending");
        publish_private_json(
            &path,
            &Pending {
                user_code: "ABC".into(),
                device_code: "secret".into(),
                expires: 0,
                next: 0,
            },
        )?;
        assert!(owner_only(&fs::metadata(&path)?));
        assert!(a.poll("OTHER").await.is_err());
        assert!(path.exists());
        assert!(
            a.poll("ABC")
                .await
                .unwrap_err()
                .to_string()
                .contains("expired")
        );
        assert!(!path.exists());
        assert!(a.publish("Laptop").await.is_err());
        assert!(!RelayLink::path(dir.path()).exists());
        Ok(())
    }
    #[tokio::test]
    async fn logout_does_not_remove_an_existing_host_registration() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Account::open(dir.path())?;
        let key = RelayLink::enable_connect(dir.path())?.public_key()?;
        publish_private_json(&a.dir.join("session"), &json!({"broken":true}))?;
        assert!(a.logout().await.is_err());
        assert!(!a.dir.join("session").exists());
        assert_eq!(RelayLink::load(dir.path())?.unwrap().public_key()?, key);
        Ok(())
    }

    #[test]
    fn roster_filters_private_fields() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Account::open(dir.path())?;
        let r = serde_json::from_value(
            json!({"login":"me","token":"secret","machines":[{"gateway_id":"id","name":"pc","public_key":"key","online":true,"device_code":"secret"}]}),
        )?;
        assert!(!a.roster(Some(r))?.to_string().contains("secret"));
        Ok(())
    }
}
