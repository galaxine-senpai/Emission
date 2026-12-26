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

fn main() {
	tauri::Builder::default()
		.setup(|app| {
			WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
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
