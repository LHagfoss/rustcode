import Foundation

enum RoutePlanner {
    struct Timing: Sendable, Equatable {
        var directStagger: Duration
        var cellularLANStagger: Duration
        var relayStagger: Duration
        var maxConcurrent: Int

        init(
            directStagger: Duration = .milliseconds(250),
            cellularLANStagger: Duration = .milliseconds(150),
            relayStagger: Duration = .milliseconds(400),
            maxConcurrent: Int = 2
        ) {
            self.directStagger = directStagger
            self.cellularLANStagger = cellularLANStagger
            self.relayStagger = relayStagger
            self.maxConcurrent = max(1, maxConcurrent)
        }

        static let standard = Timing()
    }

    struct Step: Sendable, Equatable {
        let route: LiveRemoteClient.Route
        let staggerAfter: Duration
    }

    static func isLocal(_ address: HostAddress) -> Bool {
        switch address.network {
        case .loopback, .privateLAN, .localName, .linkLocal: true
        case .overlay, .other: false
        }
    }

    static func isPreferred(_ address: HostAddress, prefersLAN: Bool) -> Bool {
        switch address.network {
        case .privateLAN, .localName, .linkLocal: prefersLAN
        case .overlay, .other: !prefersLAN
        case .loopback: false
        }
    }

    static func orderedDirectAddresses(
        _ addresses: [HostAddress],
        lastDirect: HostAddress?,
        prefersLAN: Bool?
    ) -> [HostAddress] {
        var seen = Set<HostAddress>()
        var unique = addresses.prefix(5).filter { seen.insert($0).inserted }
        guard !unique.isEmpty else { return [] }

        if let prefersLAN {
            let local = unique.filter(isLocal)
            let remote = unique.filter { !isLocal($0) }
            unique = prefersLAN ? (local + remote) : (remote + local)
            if let lastDirect, let index = unique.firstIndex(of: lastDirect) {
                let matchesCurrentPath = prefersLAN ? isLocal(lastDirect) : !isLocal(lastDirect)
                let primaryGroupEmpty = prefersLAN ? local.isEmpty : remote.isEmpty
                if matchesCurrentPath || primaryGroupEmpty {
                    unique.insert(unique.remove(at: index), at: 0)
                }
            }
        } else if let lastDirect, let index = unique.firstIndex(of: lastDirect) {
            unique.insert(unique.remove(at: index), at: 0)
        }
        return unique
    }

    static func plan(
        addresses: [HostAddress],
        lastDirect: HostAddress?,
        relay: Bool,
        prefersLAN: Bool?,
        timing: Timing = .standard
    ) -> [Step] {
        let direct = orderedDirectAddresses(addresses, lastDirect: lastDirect, prefersLAN: prefersLAN)
        var routes = direct.map(LiveRemoteClient.Route.direct)
        if relay { routes.append(.relay) }
        guard !routes.isEmpty else { return [] }

        let allDirectLocal = !direct.isEmpty && direct.allSatisfy(isLocal)
        return routes.enumerated().map { index, route in
            guard index + 1 < routes.count else {
                return Step(route: route, staggerAfter: .zero)
            }
            let nextRoute = routes[index + 1]
            let delay: Duration
            switch (route, nextRoute) {
            case (.direct(let current), .direct):
                if prefersLAN == false && isLocal(current) {
                    delay = timing.cellularLANStagger
                } else {
                    delay = timing.directStagger
                }
            case (.direct, .relay):
                if prefersLAN == false && allDirectLocal {
                    delay = timing.cellularLANStagger
                } else {
                    delay = timing.relayStagger
                }
            case (.relay, _):
                delay = .zero
            }
            return Step(route: route, staggerAfter: delay)
        }
    }

    static func mergeLearned(
        wireRoutes: [WireHostRoute]?,
        connectedAddress: HostAddress?,
        existing: StoredCredential
    ) -> StoredCredential? {
        guard existing.routingMember == nil else { return nil }
        var updated = existing
        var learnedDirect: [HostAddress] = []
        var learnedRelay: String?
        let allowsLoopback = connectedAddress?.network == .loopback || existing.host.address.network == .loopback
        let existingAddresses = Set([existing.host.address] + (existing.alternates ?? []))

        for route in wireRoutes ?? [] {
            switch route.kind {
            case "relay":
                if route.address != ConnectDial.route, learnedRelay == nil, let valid = RelayDial.validAddress(route.address) {
                    learnedRelay = valid
                }
            case "lan", "overlay", "hostname":
                guard let parsed = try? HostAddress.parse(route.address) else { continue }
                if parsed.network == .loopback && !allowsLoopback { continue }
                if parsed.network == .localName && !existingAddresses.contains(parsed) { continue }
                learnedDirect.append(parsed)
            default:
                continue
            }
        }

        if let connectedAddress {
            updated.host.address = connectedAddress
        }

        if !learnedDirect.isEmpty || connectedAddress != nil {
            var seen: Set<HostAddress> = [updated.host.address]
            let combined = learnedDirect + [existing.host.address] + (existing.alternates ?? [])
            let mergedAlternates = combined.filter { seen.insert($0).inserted }.prefix(4)
            let alternatesArray = Array(mergedAlternates)
            if !alternatesArray.isEmpty || updated.alternates != nil {
                updated.alternates = alternatesArray
            }
        }

        if let learnedRelay {
            updated.relay = learnedRelay
        }

        return updated == existing ? nil : updated
    }
}
