import AppIntents
import ComposeApp

struct OpenTillerVoice: AppIntent {
    static var title: LocalizedStringResource = "Open Tiller Voice"
    static var description = IntentDescription("Open Tiller’s voice controls. Tap Start to enable the microphone.")
    static var openAppWhenRun = true
    @MainActor func perform() async throws -> some IntentResult {
        MainViewControllerKt.OpenAssistantUrl(url: "tiller://voice")
        return .result()
    }
}

struct OpenTillerMusic: AppIntent {
    static var title: LocalizedStringResource = "Recognize Music with Tiller"
    static var openAppWhenRun = true
    @MainActor func perform() async throws -> some IntentResult {
        MainViewControllerKt.OpenAssistantUrl(url: "tiller://music")
        return .result()
    }
}

struct TillerShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: OpenTillerVoice(), phrases: ["Talk with \(.applicationName)"], shortTitle: "Tiller Voice", systemImageName: "waveform")
        AppShortcut(intent: OpenTillerMusic(), phrases: ["Recognize music with \(.applicationName)"], shortTitle: "Recognize Music", systemImageName: "music.note")
    }
}
