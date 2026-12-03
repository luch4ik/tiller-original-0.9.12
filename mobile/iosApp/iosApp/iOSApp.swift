import SwiftUI
import ComposeApp

@main
struct iOSApp: App {
    @Environment(\.scenePhase) private var scenePhase
    var body: some Scene {
        WindowGroup {
            ComposeView()
                .ignoresSafeArea(.keyboard) // Compose handles the ime itself
                .background(Color.black)
                .onOpenURL { url in MainViewControllerKt.OpenAssistantUrl(url: url.absoluteString) }
                .onChange(of: scenePhase) { phase in
                    // Permission sheets temporarily make the app inactive; they
                    // must not cancel the call that requested microphone access.
                    if phase == .background { MainViewControllerKt.AssistantBackgrounded() }
                    else if phase == .active { MainViewControllerKt.AssistantForegrounded() }
                }
        }
    }
}

struct ComposeView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> UIViewController {
        MainViewControllerKt.MainViewController()
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {}
}
