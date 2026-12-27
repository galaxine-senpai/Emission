// Minimal Tauri shell. In development it loads the running Vite dev server;
// in a release build it serves the static bundle embedded in this binary.
// The page is the same web app either way and calls nothing in here -- this
// process adds a window and sends outside links to the system browser.

// No console window behind the app on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::webview::NewWindowResponse;
use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

fn is_web_link(url: &Url) -> bool {
	matches!(url.scheme(), "http" | "https")
}

/// True for the app's own pages: the embedded bundle (`tauri://localhost`,
/// or `http://tauri.localhost` on Windows) and the Vite dev server.
fn is_app_page(url: &Url) -> bool {
	match url.scheme() {
		"tauri" | "about" | "blob" | "data" => true,
		"http" | "https" => match url.host_str() {
			Some("tauri.localhost") => true,
			Some("localhost") | Some("127.0.0.1") => cfg!(dev),
			_ => false,
		},
		_ => false,
	}
}

fn open_in_browser(url: &Url) {
	if let Err(err) = tauri_plugin_opener::open_url(url.as_str(), None::<&str>) {
		eprintln!("could not open {url}: {err}");
	}
}

/// Extra switches for the WebView2 browser on Windows.
///
/// On a laptop with two graphics adapters Windows gives a windowed app the
/// integrated one unless told otherwise, and the page asking WebGL for
/// "high-performance" is not enough on its own. This tells the web view's
/// GPU process to pick the high-performance adapter. Setting any arguments
/// replaces the web view library's defaults, so those are repeated here.
#[cfg(windows)]
const BROWSER_ARGS: &str =
	"--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --force_high_performance_gpu";

fn main() {
	tauri::Builder::default()
		.setup(|app| {
			let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default());
			#[cfg(windows)]
			let window = window.additional_browser_args(BROWSER_ARGS);
			window
				.title("Emission")
				.inner_size(1440.0, 900.0)
				.background_color(tauri::webview::Color(0x14, 0x15, 0x17, 0xff))
				// Links that ask for a new window (docs, GitHub) go to the
				// system browser, never to an in-app window.
				.on_new_window(|url, _features| {
					if is_web_link(&url) {
						open_in_browser(&url);
					}
					NewWindowResponse::Deny
				})
				// The window itself never leaves the app.
				.on_navigation(|url| {
					if is_app_page(url) {
						return true;
					}
					if is_web_link(url) {
						open_in_browser(url);
					}
					false
				})
				.build()?;
			Ok(())
		})
		.run(tauri::generate_context!())
		.expect("error while running Emission");
}
