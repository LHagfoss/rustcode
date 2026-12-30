import XCTest

final class FleetTests: XCTestCase {
    @MainActor
    private func openSidebar(_ app: XCUIApplication) {
        let sidebar = app.navigationBars.buttons["Show Threads"]
        XCTAssertTrue(sidebar.waitForExistence(timeout: 20))
        sidebar.tap()
        XCTAssertTrue(app.buttons["manage-machines"].waitForExistence(timeout: 10))
    }

    @MainActor
    private func dragEffort(_ slider: XCUIElement, from start: CGFloat = 0, to fraction: CGFloat) {
        let inset = slider.frame.height / 2
        let track = max(0, slider.frame.width - 2 * inset)
        let left = slider.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
        let thumb = left.withOffset(CGVector(dx: inset + start * track, dy: 0))
        thumb.press(forDuration: 0.05, thenDragTo: left.withOffset(CGVector(dx: inset + fraction * track, dy: 0)))
    }

    @MainActor
    func testOfflineDraft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demo-offline"]
        app.launch()
        let field = app.descendants(matching: .any)["first-message"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["create-thread"].isEnabled)
        field.tap()
        XCTAssertTrue(app.buttons["start-model"].waitForExistence(timeout: 5))
        field.typeText("Keep this draft")
        XCTAssertTrue(app.staticTexts["What’s next?"].isHittable)
        capture("Offline")
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.56)))
        XCTAssertTrue(app.staticTexts["What’s next?"].waitForExistence(timeout: 5))
        let project = app.buttons["start-project"]
        project.tap()
        app.buttons["Enter Path"].tap()
        let alert = app.alerts["Project Path"]
        alert.textFields.firstMatch.typeText("/work/project")
        alert.buttons["Use Folder"].tap()
        XCTAssertEqual(project.value as? String, "/work/project")
        XCTAssertEqual(field.value as? String, "Keep this draft")
        field.tap()
        app.buttons["start-model"].tap()
        let models = app.buttons["choose-model"]
        XCTAssertTrue(models.waitForExistence(timeout: 5))
        models.tap()
        XCTAssertTrue(app.staticTexts["Model selection unavailable"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testSwipeOnThreadClosesSidebarWithoutOpeningRow() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openSidebar(app)
        app.buttons["New Thread"].tap()
        let project = app.buttons["start-project"]
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        openSidebar(app)
        let row = app.buttons["MacBook-demo-backoff"]
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 10))
        row.swipeLeft()
        XCTAssertTrue(project.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertFalse(app.descendants(matching: .any)["reply-draft"].firstMatch.exists)
    }

    @MainActor
    func testPicker() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openSidebar(app)
        app.buttons["New Thread"].tap()
        XCTAssertTrue(app.buttons["start-project"].waitForExistence(timeout: 10))
        openSidebar(app)
        let notes = app.buttons["MacBook-demo-notes"]
        XCTAssertTrue(notes.waitForExistence(timeout: 20))
        capture("Sidebar")
        notes.tap()
        let draft = app.descendants(matching: .any)["reply-draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        app.navigationBars.buttons["Thread info"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["thread-info"].firstMatch.waitForExistence(timeout: 5))
        capture("Thread info")
        app.buttons["Close thread info"].tap()
        XCTAssertTrue(draft.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let latest = app.buttons["Latest"]
        let earlier = app.staticTexts["What changed in the sandbox since last week?"]
        for _ in 0..<4 {
            if earlier.isHittable { break }
            app.swipeDown()
        }
        XCTAssertTrue(earlier.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertTrue(latest.waitForExistence(timeout: 5))
        latest.tap()
        XCTAssertTrue(latest.waitForNonExistence(timeout: 10))
        let button = app.buttons["model-picker"]
        XCTAssertTrue(button.waitForExistence(timeout: 10))
        draft.tap()
        XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertEqual(button.value as? String, "demo-model, Off")
        let add = app.buttons["Add attachment"]
        XCTAssertTrue(add.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertLessThanOrEqual(add.frame.maxX, button.frame.minX + 1)
        add.tap()
        XCTAssertTrue(app.buttons["Files"].waitForExistence(timeout: 5))
        app.buttons["dismiss-composer-panel"].tap()
        XCTAssertTrue(app.buttons["Files"].waitForNonExistence(timeout: 5))
        capture("Composer")
        button.tap()
        let slider = app.sliders["Reasoning effort"]
        XCTAssertTrue(slider.waitForExistence(timeout: 10))
        capture("Picker")
        dragEffort(slider, to: 1)
        let title = app.buttons["choose-model"]
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "choose-model", "demo-model, High")).firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(title.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        XCTAssertTrue(slider.isHittable)
        title.tap()
        let fast = app.buttons["demo-fast-model"]
        XCTAssertTrue(fast.waitForExistence(timeout: 10))
        capture("Models")
        let search = app.textFields["Search models"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("fast")
        XCTAssertTrue(app.buttons["demo-model"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(fast.wait(for: \.isHittable, toEqual: true, timeout: 5))
        fast.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "model-picker", "demo-fast-model, Off")).firstMatch.waitForExistence(timeout: 10))
        button.tap()
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        XCTAssertTrue(slider.waitForExistence(timeout: 5))
        dragEffort(slider, to: 1)
        let toast = app.staticTexts["This machine doesn’t support that model or effort for this thread."]
        XCTAssertTrue(toast.waitForExistence(timeout: 10))
        XCTAssertEqual(title.value as? String, "demo-fast-model, Off")
        app.buttons["dismiss-toast"].firstMatch.tap()
        XCTAssertTrue(toast.waitForNonExistence(timeout: 5))
        title.tap()
        app.buttons["demo-model"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "model-picker", "demo-model, Off")).firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor
    func testFolderCollapseSurvivesRelaunch() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openSidebar(app)
        let folder = app.buttons["sidebar-group-security"]
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        if folder.value as? String == "Collapsed" { folder.tap() }
        folder.tap()
        XCTAssertEqual(folder.value as? String, "Collapsed")
        app.terminate()
        app.launch()
        openSidebar(app)
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        XCTAssertEqual(folder.value as? String, "Collapsed")
        folder.tap()
        XCTAssertEqual(folder.value as? String, "Expanded")
    }

    @MainActor
    func testSettledAndHistorySearch() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openSidebar(app)
        let shelf = app.buttons["settled-shelf"]
        XCTAssertTrue(shelf.waitForExistence(timeout: 10))
        XCTAssertTrue(shelf.isHittable)
        XCTAssertLessThan(app.buttons["manage-machines"].frame.maxY, shelf.frame.minY)
        if shelf.value as? String == "Expanded" { shelf.tap() }
        XCTAssertEqual(shelf.value as? String, "Collapsed")
        let snoozed = app.buttons["snoozed-shelf"]
        XCTAssertTrue(snoozed.waitForExistence(timeout: 10))
        if snoozed.value as? String == "Expanded" { snoozed.tap() }
        snoozed.tap()
        XCTAssertEqual(snoozed.value as? String, "Expanded")
        XCTAssertEqual(shelf.value as? String, "Collapsed")
        snoozed.tap()
        XCTAssertEqual(snoozed.value as? String, "Collapsed")
        capture("Settled")
        shelf.tap()
        XCTAssertEqual(shelf.value as? String, "Expanded")
        let parser = app.buttons["MacBook-demo-saved-parser"]
        XCTAssertTrue(parser.waitForExistence(timeout: 10))
        shelf.tap()
        XCTAssertEqual(shelf.value as? String, "Collapsed")
        XCTAssertTrue(parser.waitForNonExistence(timeout: 5))
        let search = app.textFields["Search threads"]
        XCTAssertFalse(search.exists)
        app.buttons["toggle-search"].tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("pairing guide")
        XCTAssertTrue(app.buttons["MacBook-demo-saved-docs"].waitForExistence(timeout: 10))
        capture("Search")
    }

    @MainActor
    func testNewThreadSendsFirstMessage() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        XCTAssertTrue(app.navigationBars["New Thread"].waitForExistence(timeout: 20))
        let send = app.buttons["create-thread"]
        XCTAssertTrue(send.waitForExistence(timeout: 10))
        XCTAssertFalse(send.isEnabled)
        let prompt = app.descendants(matching: .any)["first-message"].firstMatch
        XCTAssertTrue(prompt.waitForExistence(timeout: 10))
        XCTAssertFalse(app.sheets.firstMatch.exists)
        let machine = app.buttons["start-machine"]
        XCTAssertTrue(machine.waitForExistence(timeout: 5))
        let project = app.buttons["start-project"]
        XCTAssertTrue(project.exists)
        let control = app.buttons["start-model"]
        XCTAssertTrue(control.isHittable)
        XCTAssertTrue(app.buttons["Add attachment"].exists)
        capture("NewThread")
        prompt.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 10))
        let keyboardTop = keyboard.frame.minY
        app.buttons["Add attachment"].coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.15)).tap()
        XCTAssertTrue(app.buttons["Files"].waitForExistence(timeout: 5))
        XCTAssertTrue(keyboard.exists)
        XCTAssertLessThanOrEqual(app.buttons["Files"].frame.maxY, keyboardTop + 1)
        capture("Attachment options")
        let backdrop = app.buttons["dismiss-composer-panel"]
        backdrop.tap()
        XCTAssertTrue(app.buttons["Files"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(keyboard.exists)
        control.tap()
        let effort = app.sliders["Reasoning effort"]
        XCTAssertTrue(effort.waitForExistence(timeout: 5))
        XCTAssertTrue(keyboard.exists)
        XCTAssertLessThanOrEqual(effort.frame.maxY, keyboardTop + 1)
        backdrop.tap()
        XCTAssertTrue(effort.waitForNonExistence(timeout: 5))
        XCTAssertTrue(keyboard.exists)
        project.tap()
        app.buttons["~/code/rustcode"].firstMatch.tap()
        XCTAssertEqual(project.value as? String, "~/code/rustcode")
        prompt.tap()
        prompt.typeText("   ")
        XCTAssertFalse(send.isEnabled)
        prompt.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 3))
        prompt.typeText("First message from iPhone")
        XCTAssertTrue(send.isEnabled)
        machine.tap()
        app.buttons["Studio"].firstMatch.tap()
        XCTAssertEqual(machine.value as? String, "Studio")
        XCTAssertEqual(project.value as? String, "Default folder")
        XCTAssertEqual(prompt.value as? String, "First message from iPhone")
        XCTAssertEqual(control.value as? String, "Model, Off")
        control.tap()
        let slider = app.sliders["Reasoning effort"]
        XCTAssertTrue(slider.waitForExistence(timeout: 10))
        dragEffort(slider, to: 1)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "choose-model", "Model, High")).firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(slider.isHittable)
        dragEffort(slider, from: 1, to: -0.15)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "choose-model", "Model, Off")).firstMatch.waitForExistence(timeout: 5))
        dragEffort(slider, to: 1.15)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@", "choose-model", "Model, High")).firstMatch.waitForExistence(timeout: 5))
        capture("Floating effort")
        backdrop.tap()
        XCTAssertTrue(slider.waitForNonExistence(timeout: 5))
        capture("Demo New Thread")
        app.buttons["create-thread"].tap()
        let draft = app.descendants(matching: .any)["reply-draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["First message from iPhone"].waitForExistence(timeout: 10))
        XCTAssertNotEqual(draft.value as? String, "First message from iPhone")
    }

    @MainActor
    func testApprovalStaysOnItsMachine() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openSidebar(app)

        let mac = app.buttons["MacBook-demo-backoff"]
        let studio = app.buttons["Studio-demo-backoff"]
        XCTAssertTrue(mac.waitForExistence(timeout: 20))
        XCTAssertTrue(studio.waitForExistence(timeout: 10))
        XCTAssertTrue(mac.label.contains("Approval"))
        XCTAssertTrue(studio.label.contains("Approval"))
        capture("Demo Inbox")

        mac.tap()
        XCTAssertTrue(app.navigationBars["MacBook"].waitForExistence(timeout: 10))
        let review = app.buttons["Review Approval"]
        XCTAssertTrue(review.waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["code-block"].waitForExistence(timeout: 10))
        capture("Demo Thread")
        review.tap()
        let approve = app.buttons["Approve"]
        XCTAssertTrue(approve.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        approve.tap()
        XCTAssertTrue(app.buttons["send-reply"].waitForExistence(timeout: 10))
        capture("Demo Composer")
        let field = app.descendants(matching: .any)["reply-draft"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Unsaved draft")
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.03, dy: 0.5))
        edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
        XCTAssertTrue(studio.waitForExistence(timeout: 10))
        app.buttons["Close threads"].tap()
        XCTAssertTrue(app.buttons["send-reply"].waitForExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Unsaved draft")
        app.navigationBars.buttons["Show Threads"].tap()
        XCTAssertTrue(studio.waitForExistence(timeout: 10))
        studio.tap()
        XCTAssertTrue(app.navigationBars["Studio"].waitForExistence(timeout: 10))
        XCTAssertTrue(review.waitForExistence(timeout: 10))
    }

    @MainActor
    func testChooseAnEntry() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openSidebar(app)
        let machines = app.buttons["manage-machines"]
        XCTAssertTrue(machines.waitForExistence(timeout: 20))
        machines.tap()
        let picker = app.buttons["preferred-entry"]
        XCTAssertTrue(picker.waitForExistence(timeout: 10))
        capture("Machines")
        picker.tap()
        app.buttons["Studio"].firstMatch.tap()
        XCTAssertTrue(picker.waitForExistence(timeout: 10))
        XCTAssertEqual(picker.value as? String, "Studio")
    }

    @MainActor
    func testEmptyDemoCanAddAndForget() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-empty"]
        app.launch()
        openSidebar(app)
        let machines = app.buttons["manage-machines"]
        XCTAssertTrue(machines.waitForExistence(timeout: 20))
        machines.tap()
        let addLab = app.buttons["Add Lab"]
        XCTAssertTrue(addLab.waitForExistence(timeout: 10))
        capture("Connect")
        addLab.tap()
        let lab = app.buttons["machine-Lab"]
        XCTAssertTrue(lab.waitForExistence(timeout: 10))
        let forget = app.buttons["Forget"]
        app.buttons["Done"].tap()
        XCTAssertTrue(app.buttons["Lab-demo-backoff"].waitForExistence(timeout: 10))
        machines.tap()
        lab.tap()
        XCTAssertTrue(forget.waitForExistence(timeout: 10))
        forget.tap()
        let confirm = app.alerts.buttons["Forget"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 10))
        confirm.tap()
        XCTAssertTrue(addLab.waitForExistence(timeout: 10))
    }

    @MainActor
    private func capture(_ name: String) {
        let image = XCTAttachment(data: XCUIScreen.main.screenshot().pngRepresentation, uniformTypeIdentifier: "public.png")
        image.name = name + ".png"
        image.lifetime = .keepAlways
        add(image)
    }
}
