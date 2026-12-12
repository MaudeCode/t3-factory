import XCTest

final class RailNavigationTests: XCTestCase {
    @MainActor
    func testRunLinksReachTheRequestedPageOnLaunchAndWhileRunning() {
        let app = XCUIApplication()
        app.terminate()
        let first = "runs/link-first?ticket=APP-12"
        app.open(URL(string: "factory://" + first)!)
        let retry = app.buttons["Retry connection"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        retry.tap()
        XCTAssertTrue(app.webViews.staticTexts["/" + first].firstMatch.waitForExistence(timeout: 10))
        let next = "runs/link-second?ticket=APP-13"
        XCUIDevice.shared.system.open(URL(string: "factory://" + next)!)
        XCTAssertTrue(app.webViews.staticTexts["/" + next].firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor
    func testSystemSignInThenBackRetracesRelatedTicketToQueue() throws {
        continueAfterFailure = false
        let timeout: TimeInterval = 30
        let app = XCUIApplication()
        app.launch()
        let queue = app.buttons["Queue"]
        func tap(_ element: XCUIElement) {
            XCTAssertTrue(element.waitForExistence(timeout: timeout), "Missing \(element)")
            element.tap()
        }
        XCTAssertTrue(app.staticTexts["Factory is unreachable"].waitForExistence(timeout: timeout))
        tap(app.buttons["Retry connection"].firstMatch)
        tap(app.buttons["Sign in with SSO"])
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let consent = system.alerts.buttons["Continue"]
        let appConsent = app.alerts.buttons["Continue"]
        let ready = NSPredicate { _, _ in queue.exists || consent.exists || appConsent.exists }
        expectation(for: ready, evaluatedWith: nil)
        waitForExpectations(timeout: timeout)
        if consent.exists { consent.tap() }
        else if appConsent.exists { appConsent.tap() }
        let start = app.buttons["Start a run"].firstMatch
        tap(start)
        XCTAssertTrue(app.webViews.textFields["Ticket number"].firstMatch.waitForExistence(timeout: timeout))
        XCTAssertTrue(app.webViews.buttons["Start next eligible ticket"].firstMatch.isEnabled)
        tap(app.buttons["Back"].firstMatch)
        XCTAssertTrue(start.waitForExistence(timeout: timeout))
        tap(queue)
        let options = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Start options")).firstMatch
        tap(options)
        XCTAssertTrue(app.navigationBars["Start options"].waitForExistence(timeout: timeout))
        XCTAssertFalse(app.textFields["Find a ticket"].exists)
        try app.performAccessibilityAudit(for: .contrast)
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Provider")).firstMatch)
        let codex = app.buttons["Codex"].firstMatch
        XCTAssertTrue(codex.waitForExistence(timeout: timeout))
        try app.performAccessibilityAudit(for: .contrast)
        codex.tap()
        tap(app.buttons["BackButton"].firstMatch)
        tap(app.buttons["Apply options"].firstMatch)
        XCTAssertTrue(app.buttons["Start options · Codex"].firstMatch.waitForExistence(timeout: timeout))
        tap(app.buttons["Filter"].firstMatch)
        let search = app.textFields["Find a ticket"].firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: timeout))
        XCTAssertFalse(app.webViews.textFields["Find a ticket"].exists)
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Project")).firstMatch)
        tap(app.buttons["Example"].firstMatch)
        tap(app.buttons["BackButton"].firstMatch)
        tap(app.buttons["Apply filters"].firstMatch)
        tap(app.buttons["Filter"].firstMatch)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Project", "Example")).firstMatch.waitForExistence(timeout: timeout))
        tap(app.buttons["Cancel"].firstMatch)
        let ticket = app.links.matching(NSPredicate(format: "label BEGINSWITH %@", "Synthetic ticket APP-1")).firstMatch
        tap(ticket)
        tap(app.staticTexts["A finished blocker"].firstMatch)

        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(app.webViews.staticTexts["Synthetic ticket APP-90"].firstMatch.waitForExistence(timeout: timeout))
        tap(back)
        XCTAssertTrue(app.webViews.staticTexts["Synthetic ticket APP-1"].firstMatch.waitForExistence(timeout: timeout))
        tap(back)
        XCTAssertTrue(ticket.waitForExistence(timeout: timeout))
        XCTAssertTrue(queue.isSelected)
    }
}
