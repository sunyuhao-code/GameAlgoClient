import UIKit
import WebKit

final class AppDelegate: UIResponder, UIApplicationDelegate {}

@objc(GameAlgoWebViewSceneDelegate)
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        guard
            let rawURL = ProcessInfo.processInfo.environment["GAMEALGO_E2E_URL"]
                ?? CommandLine.arguments.first(where: { $0.hasPrefix("http://127.0.0.1:") }),
            let url = URL(string: rawURL)
        else {
            fatalError("GAMEALGO_E2E_URL is required")
        }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        let viewController = UIViewController()
        viewController.view = webView

        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = viewController
        window.makeKeyAndVisible()
        self.window = window

        webView.load(URLRequest(url: url))
    }
}

UIApplicationMain(
    CommandLine.argc,
    CommandLine.unsafeArgv,
    nil,
    NSStringFromClass(AppDelegate.self)
)
