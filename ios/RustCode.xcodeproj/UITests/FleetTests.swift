import XCTest

final class FleetTests: XCTestCase {
    @MainActor
    func testApprovalStaysOnItsMachine() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()

        let mac = app.buttons["MacBook-demo-backoff"]
        let studio = app.buttons["Studio-demo-backoff"]
        XCTAssertTrue(mac.waitForExistence(timeout: 20))
        XCTAssertTrue(studio.waitForExistence(timeout: 10))
        let inbox = XCTAttachment(data: XCUIScreen.main.screenshot().pngRepresentation, uniformTypeIdentifier: "public.png")
        inbox.name = "Demo Inbox.png"
        inbox.lifetime = .keepAlways
        add(inbox)

        mac.tap()
        XCTAssertTrue(app.navigationBars["MacBook"].waitForExistence(timeout: 10))
        let review = app.buttons["Review Approval"]
        XCTAssertTrue(review.waitForExistence(timeout: 10))
        review.tap()
        let approve = app.buttons["Approve"]
        XCTAssertTrue(approve.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        approve.tap()
        XCTAssertTrue(app.buttons["send-reply"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(studio.waitForExistence(timeout: 10))
        studio.tap()
        XCTAssertTrue(app.navigationBars["Studio"].waitForExistence(timeout: 10))
        XCTAssertTrue(review.waitForExistence(timeout: 10))
    }
}
