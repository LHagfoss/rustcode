import Foundation

public struct HubMember: Decodable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let online: Bool
    public let seen: TimeInterval
}

struct HubRoster: Decodable, Sendable {
    let type: String
    let members: [HubMember]

    func validated(hub: String) throws -> [HubMember] {
        guard type == "mobile_fleet", members.count <= 64,
              Set(members.map(\.id)).count == members.count,
              members.allSatisfy({ $0.id != hub && $0.id.utf8.count == 32 && $0.id.allSatisfy(\.isHexDigit) })
        else { throw RemoteError.invalidFrame("fleet identity") }
        return members
    }
}
