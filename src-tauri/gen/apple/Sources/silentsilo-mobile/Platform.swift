// What Android's FilesPlugin.kt and PdfPages.kt do, for `src-tauri/src/ios.rs`:
// the document picker, the camera, handing a file to another app, PDF pages,
// opening a link, and the provider's sign-in page. Each entry point is called
// from a Rust worker thread and waits for the main thread when it shows UI.

import AuthenticationServices
import Foundation
import PDFKit
import UIKit
import UniformTypeIdentifiers
import WebKit

/// The view controller anything shown here is presented from.
func topController() -> UIViewController? {
  let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
  let scene =
    scenes.first { $0.activationState == .foregroundActive }
    ?? scenes.first { $0.activationState == .foregroundInactive }
    ?? scenes.first
  let window = scene?.windows.first { $0.isKeyWindow } ?? scene?.windows.first
  var top = window?.rootViewController
  while let next = top?.presentedViewController { top = next }
  return top
}

/// A C string the caller owns and gives back through `ss_free`.
private func owned(_ text: String) -> UnsafeMutablePointer<CChar>? {
  strdup(text)
}

// MARK: - Picking files

final class FilePicker: NSObject, UIDocumentPickerDelegate {
  static let shared = FilePicker()
  private var done = DispatchSemaphore(value: 0)
  private var picked: [URL] = []

  /// The files chosen, copied by iOS into this app's temporary folder.
  func pick() -> [URL] {
    done = DispatchSemaphore(value: 0)
    picked = []
    DispatchQueue.main.async {
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
      picker.allowsMultipleSelection = true
      picker.delegate = self
      guard let top = topController() else {
        self.done.signal()
        return
      }
      top.present(picker, animated: true)
    }
    done.wait()
    return picked
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    picked = urls
    done.signal()
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    done.signal()
  }
}

@_cdecl("ss_pick_files")
public func ssPickFiles() -> UnsafeMutablePointer<CChar>? {
  let files = FilePicker.shared.pick().map { url -> [String: Any] in
    let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
    return [
      "uri": url.path,
      "name": url.lastPathComponent,
      "size": values?.fileSize ?? 0,
      "mimeType": values?.contentType?.preferredMIMEType ?? "",
    ]
  }
  guard let data = try? JSONSerialization.data(withJSONObject: ["files": files]),
    let text = String(data: data, encoding: .utf8)
  else { return nil }
  return owned(text)
}

// MARK: - The camera

final class Camera: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
  static let shared = Camera()
  private var done = DispatchSemaphore(value: 0)
  private var path: String?
  private var folder = ""

  /// A photo written as JPEG into `folder`, or nil when none was taken.
  func take(into folder: String) -> String? {
    guard UIImagePickerController.isSourceTypeAvailable(.camera) else { return nil }
    done = DispatchSemaphore(value: 0)
    path = nil
    self.folder = folder
    DispatchQueue.main.async {
      let picker = UIImagePickerController()
      picker.sourceType = .camera
      picker.delegate = self
      guard let top = topController() else {
        self.done.signal()
        return
      }
      top.present(picker, animated: true)
    }
    done.wait()
    return path
  }

  func imagePickerController(
    _ picker: UIImagePickerController,
    didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
  ) {
    if let image = info[.originalImage] as? UIImage, let jpeg = image.jpegData(compressionQuality: 0.9) {
      try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
      let file = (folder as NSString).appendingPathComponent("\(UUID().uuidString).jpg")
      if FileManager.default.createFile(atPath: file, contents: jpeg) {
        path = file
      }
    }
    picker.dismiss(animated: true)
    done.signal()
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    picker.dismiss(animated: true)
    done.signal()
  }
}

@_cdecl("ss_take_photo")
public func ssTakePhoto(_ folder: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
  Camera.shared.take(into: String(cString: folder)).flatMap(owned)
}

// MARK: - Other apps and links

/// The share sheet for a file: open it in another app, save it to Files.
/// The decrypted copy is readable only while the iPhone is unlocked, and
/// goes as soon as the sheet closes: whatever took it has its own copy.
@_cdecl("ss_open_with")
public func ssOpenWith(_ path: UnsafePointer<CChar>) -> Bool {
  let url = URL(fileURLWithPath: String(cString: path))
  let manager = FileManager.default
  try? manager.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
  // The file sits alone in a folder of its own under `open`; the folder goes
  // with it, and nothing else is ever removed from here.
  let folder = url.deletingLastPathComponent()
  let inOpen = folder.deletingLastPathComponent().lastPathComponent == "open"
  let shown = DispatchSemaphore(value: 0)
  var ok = false
  DispatchQueue.main.async {
    if let top = topController() {
      let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      sheet.completionWithItemsHandler = { _, _, _, _ in
        try? manager.removeItem(at: inOpen ? folder : url)
      }
      sheet.popoverPresentationController?.sourceView = top.view
      top.present(sheet, animated: true)
      ok = true
    }
    shown.signal()
  }
  shown.wait()
  return ok
}

/// A web page in Safari, for links the app shows.
@_cdecl("ss_open_url")
public func ssOpenUrl(_ link: UnsafePointer<CChar>) -> Bool {
  guard let url = URL(string: String(cString: link)) else { return false }
  DispatchQueue.main.async { UIApplication.shared.open(url) }
  return true
}

// MARK: - Signing in to a cloud provider

/// The provider's sign-in page in an authentication sheet, which keeps the
/// app running: the answer comes back to the app's own listener on
/// 127.0.0.1, which a suspended app could not take. The sheet never sees a
/// callback of its own; the app closes it once the listener has the code.
final class SignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
  static let shared = SignIn()
  private var session: ASWebAuthenticationSession?

  func open(_ url: URL) {
    DispatchQueue.main.async {
      self.session?.cancel()
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "silentsilo-signin") { _, _ in
        self.session = nil
      }
      session.presentationContextProvider = self
      // No cookies shared with Safari, and no system alert before the page.
      session.prefersEphemeralWebBrowserSession = true
      self.session = session
      session.start()
    }
  }

  func close() {
    DispatchQueue.main.async {
      self.session?.cancel()
      self.session = nil
    }
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    topController()?.view.window ?? ASPresentationAnchor()
  }
}

@_cdecl("ss_sign_in_open")
public func ssSignInOpen(_ link: UnsafePointer<CChar>) -> Bool {
  guard let url = URL(string: String(cString: link)) else { return false }
  SignIn.shared.open(url)
  return true
}

@_cdecl("ss_sign_in_close")
public func ssSignInClose() {
  SignIn.shared.close()
}

// MARK: - PDF pages

@_cdecl("ss_pdf_pages")
public func ssPdfPages(_ path: UnsafePointer<CChar>) -> Int32 {
  guard let document = PDFDocument(url: URL(fileURLWithPath: String(cString: path))) else {
    return -1
  }
  return Int32(document.pageCount)
}

/// Page `index` as a PNG `width` pixels wide, in a buffer the caller frees
/// with `ss_free`; its length goes to `length`.
@_cdecl("ss_pdf_page")
public func ssPdfPage(
  _ path: UnsafePointer<CChar>, _ index: Int32, _ width: Int32, _ length: UnsafeMutablePointer<Int>
) -> UnsafeMutableRawPointer? {
  guard let document = PDFDocument(url: URL(fileURLWithPath: String(cString: path))),
    let page = document.page(at: Int(index))
  else { return nil }
  let bounds = page.bounds(for: .mediaBox)
  guard bounds.width > 0, bounds.height > 0 else { return nil }
  // Within what the app asks for, and never more than about 12 million
  // pixels: a page a few points wide and miles tall would take all the memory.
  let maxPixels: CGFloat = 12_000_000
  var wide = CGFloat(min(max(width, 200), 2400))
  var scale = wide / bounds.width
  var tall = max(1, (bounds.height * scale).rounded())
  if wide * tall > maxPixels {
    let shrink = (maxPixels / (wide * tall)).squareRoot()
    wide = max(1, (wide * shrink).rounded(.down))
    scale = wide / bounds.width
    tall = max(1, (bounds.height * scale).rounded(.down))
  }
  let size = CGSize(width: wide, height: tall)
  let format = UIGraphicsImageRendererFormat()
  format.scale = 1
  let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
    UIColor.white.setFill()
    context.fill(CGRect(origin: .zero, size: size))
    context.cgContext.translateBy(x: 0, y: size.height)
    context.cgContext.scaleBy(x: scale, y: -scale)
    page.draw(with: .mediaBox, to: context.cgContext)
  }
  guard let png = image.pngData(), let buffer = malloc(png.count) else { return nil }
  png.copyBytes(to: buffer.assumingMemoryBound(to: UInt8.self), count: png.count)
  length.pointee = png.count
  return buffer
}

@_cdecl("ss_free")
public func ssFree(_ pointer: UnsafeMutableRawPointer?) {
  free(pointer)
}

// MARK: - The app switcher

/// Android keeps the app out of its recents screenshot with FLAG_SECURE.
/// iOS takes its snapshot after the scene enters the background, so a plain
/// view laid over the window by then is what the app switcher shows.
final class PrivacyCover {
  static let shared = PrivacyCover()
  private var covers: [UIView] = []

  func install() {
    let center = NotificationCenter.default
    // From the moment the scene stops being active: the app switcher shows
    // the card while the scene is only inactive. A Face ID or NFC sheet does
    // that too, and covers the app itself anyway.
    for name in [UIScene.willDeactivateNotification, UIScene.didEnterBackgroundNotification] {
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        self?.cover(note.object as? UIWindowScene)
      }
    }
    center.addObserver(
      forName: UIScene.didActivateNotification, object: nil, queue: .main
    ) { [weak self] _ in
      self?.uncover()
    }
    // Only a real departure: the lock set to "At once" waits for this.
    center.addObserver(forName: UIScene.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
      ss_entered_background()
    }
    // The iPhone locked (side button or auto-lock), as Android's screen off.
    center.addObserver(
      forName: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil, queue: .main
    ) { _ in
      ss_protected_data_going()
    }
  }

  private func cover(_ scene: UIWindowScene?) {
    guard covers.isEmpty, let window = scene?.windows.first else { return }
    let view = UIView(frame: window.bounds)
    view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.backgroundColor = .systemBackground
    let card = Self.card()
    view.addSubview(card)
    NSLayoutConstraint.activate([
      card.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      card.centerYAnchor.constraint(equalTo: view.centerYAnchor),
    ])
    window.addSubview(view)
    covers.append(view)
  }

  /// The lock, the name, and a line saying the contents are hidden: a blank
  /// card read as an app that had not drawn yet.
  private static func card() -> UIView {
    let tile = UIView()
    tile.backgroundColor = UIColor(red: 0.486, green: 0.227, blue: 0.929, alpha: 1)
    tile.layer.cornerRadius = 18
    tile.layer.cornerCurve = .continuous
    let lock = UIImageView(
      image: UIImage(systemName: "lock.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 30, weight: .semibold))
    )
    lock.tintColor = .white
    lock.translatesAutoresizingMaskIntoConstraints = false
    tile.addSubview(lock)
    tile.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      tile.widthAnchor.constraint(equalToConstant: 72),
      tile.heightAnchor.constraint(equalToConstant: 72),
      lock.centerXAnchor.constraint(equalTo: tile.centerXAnchor),
      lock.centerYAnchor.constraint(equalTo: tile.centerYAnchor),
    ])
    let name = UILabel()
    name.text = "SilentSilo"
    name.font = .systemFont(ofSize: 22, weight: .bold)
    name.textColor = .label
    let hidden = UILabel()
    hidden.text = NSLocalizedString("privacy_cover", comment: "")
    hidden.font = .preferredFont(forTextStyle: .subheadline)
    hidden.textColor = .secondaryLabel
    let stack = UIStackView(arrangedSubviews: [tile, name, hidden])
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 12
    stack.setCustomSpacing(18, after: tile)
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
  }

  private func uncover() {
    covers.forEach { $0.removeFromSuperview() }
    covers.removeAll()
  }
}

@_cdecl("ss_privacy_cover_install")
public func ssPrivacyCoverInstall() {
  DispatchQueue.main.async { PrivacyCover.shared.install() }
}

// MARK: - Files shared from other apps

/// Where shared files wait for the import: Application Support, which iOS
/// never empties on its own, unlike the temporary folder it clears while
/// the app is not running. Kept out of backups.
private func sharedStore() -> URL {
  let manager = FileManager.default
  let base = manager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
    ?? manager.temporaryDirectory
  var store = base.appendingPathComponent("SharedIncoming", isDirectory: true)
  try? manager.createDirectory(at: store, withIntermediateDirectories: true)
  var values = URLResourceValues()
  values.isExcludedFromBackup = true
  try? store.setResourceValues(values)
  return store
}

/// Moves what the share extension left in the app group's Inbox into this
/// app's own store, where the import reads and then deletes it, and returns
/// `{"files": [...]}` in the shape the picker returns. Moved rather than
/// listed, so each shared file is offered once.
@_cdecl("ss_take_shared")
public func ssTakeShared() -> UnsafeMutablePointer<CChar>? {
  let manager = FileManager.default
  var files: [[String: Any]] = []
  let store = sharedStore()
  if let inbox = manager.containerURL(forSecurityApplicationGroupIdentifier: "group.com.silentsilo.mobile")?
    .appendingPathComponent("Inbox", isDirectory: true),
    let folders = try? manager.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil)
  {
    let taken = store
    // A folder whose name starts with "." is still being written; one a
    // day old was left by an extension the system stopped half way, and
    // holds a part of someone's file: removed.
    for folder in folders where folder.lastPathComponent.hasPrefix(".") {
      let made = (try? folder.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date()
      if Date().timeIntervalSince(made) > 24 * 60 * 60 {
        try? manager.removeItem(at: folder)
      }
    }
    for folder in folders where !folder.lastPathComponent.hasPrefix(".") {
      guard let file = (try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil))?.first
      else { continue }
      let target = taken.appendingPathComponent(folder.lastPathComponent, isDirectory: true)
      do {
        try manager.createDirectory(at: target, withIntermediateDirectories: true)
        try manager.moveItem(at: file, to: target.appendingPathComponent(file.lastPathComponent))
        try? manager.removeItem(at: folder)
      } catch {
        continue
      }
    }
  }
  // Everything taken and not imported yet, this time's and earlier ones':
  // the import deletes what it read, so nothing shared is lost to a closed
  // app; Cancel on the save screen deletes what it was offered. The app
  // keeps each once, by path. The temporary folder is where builds before
  // this one kept them.
  let earlier = manager.temporaryDirectory.appendingPathComponent("shared", isDirectory: true)
  let waiting = [store, earlier].flatMap {
    (try? manager.contentsOfDirectory(at: $0, includingPropertiesForKeys: nil)) ?? []
  }
  for folder in waiting {
    guard let file = (try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil))?.first
    else { continue }
    let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    files.append([
      "uri": file.path,
      "name": file.lastPathComponent,
      "size": size,
      "mimeType": UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "",
    ])
  }
  let data = (try? JSONSerialization.data(withJSONObject: ["files": files])) ?? Data("{\"files\":[]}".utf8)
  return owned(String(decoding: data, as: UTF8.self))
}

// MARK: - iCloud Drive

/// SilentSilo's `Documents` in iCloud Drive, made on first use, for the
/// backup storage kind `icloud`; nil when iCloud Drive is off or signed out.
/// Called from Rust's worker threads, never the main one: iOS may take a
/// while the first time it sets the container up.
@_cdecl("ss_icloud_documents")
public func ssICloudDocuments() -> UnsafeMutablePointer<CChar>? {
  let manager = FileManager.default
  guard manager.ubiquityIdentityToken != nil,
    let root = manager.url(forUbiquityContainerIdentifier: "iCloud.com.silentsilo.mobile")
  else { return nil }
  let documents = root.appendingPathComponent("Documents", isDirectory: true)
  try? manager.createDirectory(at: documents, withIntermediateDirectories: true)
  return strdup(documents.path)
}

// MARK: - Theme and back gesture

/// Every window of the app, in every scene.
private func appWindows() -> [UIWindow] {
  UIApplication.shared.connectedScenes
    .compactMap { $0 as? UIWindowScene }
    .flatMap { $0.windows }
}

/// The theme chosen in the app, for the status bar and the system sheets:
/// "dark", "light", or anything else to follow the phone.
@_cdecl("ss_set_theme")
public func ssSetTheme(_ choice: UnsafePointer<CChar>) {
  let value = String(cString: choice)
  DispatchQueue.main.async {
    let style: UIUserInterfaceStyle =
      value == "dark" ? .dark : value == "light" ? .light : .unspecified
    appWindows().forEach { $0.overrideUserInterfaceStyle = style }
  }
}

/// Swiping from the left edge goes back, as in every iPhone app. The page
/// keeps its screens in the history (`back.ts`), so the gesture closes the
/// open sheet or detail rather than leaving the app.
@_cdecl("ss_back_gesture_install")
public func ssBackGestureInstall() {
  func webViews(in view: UIView) -> [WKWebView] {
    (view as? WKWebView).map { [$0] } ?? view.subviews.flatMap { webViews(in: $0) }
  }
  func enable() {
    for window in appWindows() {
      webViews(in: window).forEach { $0.allowsBackForwardNavigationGestures = true }
    }
  }
  // Now, and each time the scene comes up: the web view may not exist yet
  // when this runs at launch. Setting it again changes nothing.
  DispatchQueue.main.async { enable() }
  NotificationCenter.default.addObserver(
    forName: UIScene.didActivateNotification, object: nil, queue: .main
  ) { _ in enable() }
}
