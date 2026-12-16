// herdr-calendar: reads the Mac's calendars (EventKit) for the calendar mod.
//
//   open -g -n -W -a HerdrCalendar.app --args --from <epoch s> --to <epoch s> --out <file.json>
//
// It is an app bundle, not a bare CLI, so macOS asks for calendar access in its
// own name (Herdr.app declares no calendar use, so a child of Herdr would be
// refused). Launched with `open`, it is its own responsible process; it writes
// JSON to --out atomically and exits. Google, iCloud and Exchange calendars show
// up once they are added in System Settings > Internet Accounts.

import AppKit
import EventKit

struct Cal: Encodable {
    let id: String
    let title: String
    let color: String
    let source: String
}

struct Person: Encodable {
    let name: String
    let email: String?
    let status: String
    let me: Bool
}

struct Event: Encodable {
    let id: String
    let uid: String
    let title: String
    let start: Double   // epoch ms
    let end: Double
    let allDay: Bool
    let calendar: String
    let location: String?
    let notes: String?
    let url: String?
    let status: String
    let recurring: Bool
    let organizer: String?
    let attendees: [Person]
    let declined: Bool
}

struct Output: Encodable {
    var access: String = "unknown"   // full | denied | restricted | writeOnly | notDetermined
    var calendars: [Cal] = []
    var events: [Event] = []
    var from: Double = 0
    var to: Double = 0
    var generated: Double = Date().timeIntervalSince1970 * 1000
    var error: String? = nil
}

func arg(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

func write(_ out: Output, to path: String) {
    let enc = JSONEncoder()
    let data = (try? enc.encode(out)) ?? Data("{\"error\":\"encode failed\"}".utf8)
    let url = URL(fileURLWithPath: path)
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? data.write(to: url, options: .atomic)
}

func hex(_ cg: CGColor?) -> String {
    guard let cg, let c = NSColor(cgColor: cg)?.usingColorSpace(.sRGB) else { return "#888888" }
    return String(format: "#%02x%02x%02x", Int(c.redComponent * 255), Int(c.greenComponent * 255), Int(c.blueComponent * 255))
}

func statusName(_ s: EKParticipantStatus) -> String {
    switch s {
    case .accepted: return "accepted"
    case .declined: return "declined"
    case .tentative: return "tentative"
    case .pending: return "pending"
    case .delegated: return "delegated"
    case .completed: return "completed"
    case .inProcess: return "inProcess"
    default: return "unknown"
    }
}

func accessName(_ s: EKAuthorizationStatus) -> String {
    switch s {
    case .fullAccess: return "full"
    case .writeOnly: return "writeOnly"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func email(_ url: URL?) -> String? {
    guard let s = url?.absoluteString, s.lowercased().hasPrefix("mailto:") else { return nil }
    return String(s.dropFirst(7))
}

guard let outPath = arg("--out") else {
    FileHandle.standardError.write(Data("usage: herdr-calendar --from <s> --to <s> --out <file>\n".utf8))
    exit(2)
}
var out = Output()
let now = Date().timeIntervalSince1970
let from = Double(arg("--from") ?? "") ?? (now - 7 * 86400)
let to = Double(arg("--to") ?? "") ?? (now + 35 * 86400)
out.from = from * 1000
out.to = to * 1000

let store = EKEventStore()
var status = EKEventStore.authorizationStatus(for: .event)
if status == .notDetermined {
    // The prompt needs a running app: become a (Dock-less) accessory app first.
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.accessory)
    NSApp.activate(ignoringOtherApps: true)
    let done = DispatchSemaphore(value: 0)
    store.requestFullAccessToEvents { _, _ in done.signal() }
    while done.wait(timeout: .now()) == .timedOut {
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    status = EKEventStore.authorizationStatus(for: .event)
}
out.access = accessName(status)
guard status == .fullAccess else {
    write(out, to: outPath)
    exit(0)
}

// Ask the accounts (Google CalDAV, …) to sync. With --refresh, wait up to 10 s
// for the store to report a change (calendars added or removed in Google show up).
store.refreshSourcesIfNecessary()
if CommandLine.arguments.contains("--refresh") {
    var changed = false
    let obs = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: nil) { _ in changed = true }
    let deadline = Date().addingTimeInterval(10)
    while !changed && Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    // A change often comes in bursts: give the rest a moment.
    if changed { RunLoop.current.run(until: Date().addingTimeInterval(1.5)) }
    NotificationCenter.default.removeObserver(obs)
    store.reset()
}

let cals = store.calendars(for: .event)
out.calendars = cals.map { Cal(id: $0.calendarIdentifier, title: $0.title, color: hex($0.cgColor), source: $0.source?.title ?? "") }

let pred = store.predicateForEvents(withStart: Date(timeIntervalSince1970: from), end: Date(timeIntervalSince1970: to), calendars: cals)
out.events = store.events(matching: pred).map { e in
    let people = (e.attendees ?? []).map { p in
        Person(name: p.name ?? email(p.url) ?? "", email: email(p.url), status: statusName(p.participantStatus), me: p.isCurrentUser)
    }
    let mine = people.first(where: { $0.me })
    let st: String
    switch e.status {
    case .confirmed: st = "confirmed"
    case .tentative: st = "tentative"
    case .canceled: st = "canceled"
    default: st = "none"
    }
    return Event(
        id: e.eventIdentifier ?? UUID().uuidString,
        uid: e.calendarItemExternalIdentifier ?? "",
        title: e.title ?? "(no title)",
        start: e.startDate.timeIntervalSince1970 * 1000,
        end: e.endDate.timeIntervalSince1970 * 1000,
        allDay: e.isAllDay,
        calendar: e.calendar.calendarIdentifier,
        location: e.location?.isEmpty == false ? e.location : nil,
        notes: e.notes?.isEmpty == false ? e.notes : nil,
        url: e.url?.absoluteString,
        status: st,
        recurring: e.hasRecurrenceRules,
        organizer: e.organizer.flatMap { $0.name ?? email($0.url) },
        attendees: people,
        declined: mine?.status == "declined"
    )
}.sorted { $0.start < $1.start }

write(out, to: outPath)
exit(0)
