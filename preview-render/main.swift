// preview-render: turns a file into something the file-preview mod can draw.
//
//   preview-render <file> --out <dir> [--page N] [--max PX]
//
// Prints one JSON line. Images, PDF pages and Quick Look thumbnails are written
// as PNG (or copied as-is for PNG/JPEG/GIF/SVG) to <dir>, named by a hash of the
// file's path, size, mtime, page and size limit, so repeat views are instant.
// Text-like files are only classified ("kind":"text"); the mod reads them itself.

import AppKit
import AVFoundation
import CryptoKit
import ImageIO
import PDFKit
import QuickLookThumbnailing
import UniformTypeIdentifiers

struct Result: Encodable {
    var kind = "none"          // image | pdf | text | media | thumbnail | none
    var image: String? = nil   // file name inside --out
    var width: Int? = nil      // the original's pixel (or point) size
    var height: Int? = nil
    var pages: Int? = nil
    var page: Int? = nil
    var duration: Double? = nil
    var type: String = ""      // a readable kind, "PNG image", "PDF document", ...
    var uti: String = ""
    var bytes: Int = 0
    var error: String? = nil
}

func emit(_ r: Result) -> Never {
    let data = try! JSONEncoder().encode(r)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    exit(0)
}

// MARK: Arguments

var path = ""
var outDir = ""
var page = 1
var maxPx = 2400
var it = CommandLine.arguments.dropFirst().makeIterator()
while let a = it.next() {
    switch a {
    case "--out": outDir = it.next() ?? ""
    case "--page": page = max(1, Int(it.next() ?? "1") ?? 1)
    case "--max": maxPx = max(64, min(8192, Int(it.next() ?? "2400") ?? 2400))
    default: path = a
    }
}
guard !path.isEmpty, !outDir.isEmpty else {
    fputs("usage: preview-render <file> --out <dir> [--page N] [--max PX]\n", stderr)
    exit(2)
}

let url = URL(fileURLWithPath: path)
var result = Result()
let values = try? url.resourceValues(forKeys: [.contentTypeKey, .fileSizeKey, .contentModificationDateKey, .isDirectoryKey])
guard let values = values else {
    result.error = "Can't read this file"
    emit(result)
}
if values.isDirectory == true {
    result.error = "This is a folder"
    emit(result)
}
let type = values.contentType ?? UTType(filenameExtension: url.pathExtension) ?? .data
result.uti = type.identifier
result.type = type.localizedDescription ?? url.pathExtension.uppercased()
result.bytes = values.fileSize ?? 0
let mtime = values.contentModificationDate?.timeIntervalSince1970 ?? 0

try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

func cacheName(_ ext: String) -> String {
    let key = "\(url.standardizedFileURL.path)|\(result.bytes)|\(mtime)|\(page)|\(maxPx)"
    let digest = SHA256.hash(data: Data(key.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
    return "\(digest).\(ext)"
}

func outPath(_ name: String) -> String { (outDir as NSString).appendingPathComponent(name) }

func writePNG(_ cg: CGImage, to name: String) -> Bool {
    let rep = NSBitmapImageRep(cgImage: cg)
    guard let data = rep.representation(using: .png, properties: [:]) else { return false }
    return (try? data.write(to: URL(fileURLWithPath: outPath(name)))) != nil
}

// MARK: Text

let textish: [UTType] = [.text, .sourceCode, .json, .xml, .yaml, .commaSeparatedText, .tabSeparatedText, .propertyList, .shellScript]
let textExts: Set<String> = ["md", "markdown", "mdx", "txt", "log", "csv", "tsv", "json", "jsonc", "yaml", "yml", "toml", "ini",
                             "env", "conf", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "swift", "java",
                             "kt", "c", "h", "cpp", "hpp", "cs", "php", "sh", "zsh", "bash", "fish", "sql", "html", "css",
                             "scss", "vue", "svelte", "lua", "dockerfile", "gitignore", "lock"]
let ext = url.pathExtension.lowercased()
if type != .svg && (textExts.contains(ext) || (textish.contains { type.conforms(to: $0) } && !type.conforms(to: .rtf))) {
    result.kind = "text"
    emit(result)
}

// MARK: Images

if type.conforms(to: .image) {
    result.kind = "image"
    // GPUI draws these itself at full quality: copy, don't convert.
    let direct: [String: UTType] = ["png": .png, "jpg": .jpeg, "gif": .gif]
    if let (outExt, _) = direct.first(where: { type.conforms(to: $0.value) }) {
        let name = cacheName(outExt)
        if !FileManager.default.fileExists(atPath: outPath(name)) {
            try? FileManager.default.copyItem(atPath: path, toPath: outPath(name))
        }
        result.image = name
        if let src = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let p = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] {
            result.width = p[kCGImagePropertyPixelWidth] as? Int
            result.height = p[kCGImagePropertyPixelHeight] as? Int
        }
        emit(result)
    }
    // SVG: rasterize at full size here; GPUI would rasterize at the file's own (often 1em) size and blur.
    if type.conforms(to: .svg), let img = NSImage(contentsOf: url) {
        var w = Double(img.size.width), h = Double(img.size.height)
        if w < 16, let text = try? String(contentsOf: url, encoding: .utf8),
           let r = text.range(of: #"viewBox\s*=\s*"([^"]+)""#, options: .regularExpression) {
            let nums = text[r].split(whereSeparator: { !"0123456789.-".contains($0) }).compactMap { Double($0) }
            if nums.count >= 4, nums[2] > 0, nums[3] > 0 { w = nums[2]; h = nums[3] }
        }
        let k = 512 / max(w, h, 1)
        result.width = Int(w * k); result.height = Int(h * k)
        let name = cacheName("png")
        if !FileManager.default.fileExists(atPath: outPath(name)) {
            let px = Double(min(maxPx, 2048)), sc = px / max(w, h, 1)
            let pw = Int(w * sc), ph = Int(h * sc)
            if let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pw, pixelsHigh: ph, bitsPerSample: 8,
                                          samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                          bytesPerRow: 0, bitsPerPixel: 0) {
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
                img.draw(in: NSRect(x: 0, y: 0, width: pw, height: ph))
                NSGraphicsContext.restoreGraphicsState()
                if let data = rep.representation(using: .png, properties: [:]) {
                    try? data.write(to: URL(fileURLWithPath: outPath(name)))
                }
            }
        }
        if FileManager.default.fileExists(atPath: outPath(name)) { result.image = name; emit(result) }
    }
    // HEIC, WebP, TIFF, BMP, RAW, PSD, ICNS…: decode with ImageIO (EXIF rotation applied) to PNG.
    if let src = CGImageSourceCreateWithURL(url as CFURL, nil) {
        if let p = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] {
            result.width = p[kCGImagePropertyPixelWidth] as? Int
            result.height = p[kCGImagePropertyPixelHeight] as? Int
        }
        let name = cacheName("png")
        if FileManager.default.fileExists(atPath: outPath(name)) { result.image = name; emit(result) }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPx,
        ]
        if let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary), writePNG(cg, to: name) {
            result.image = name
            emit(result)
        }
    }
    // Fall through to Quick Look for anything ImageIO can't open.
}

// MARK: PDF

if type.conforms(to: .pdf), let doc = PDFDocument(url: url) {
    result.kind = "pdf"
    result.pages = doc.pageCount
    let index = min(page, max(1, doc.pageCount)) - 1
    result.page = index + 1
    if let p = doc.page(at: index) {
        let box = p.bounds(for: .mediaBox)
        let rotated = p.rotation % 180 != 0
        let w = rotated ? box.height : box.width, h = rotated ? box.width : box.height
        result.width = Int(w); result.height = Int(h)
        let name = cacheName("png")
        if !FileManager.default.fileExists(atPath: outPath(name)) {
            let scale = CGFloat(maxPx) / max(w, h)
            let size = CGSize(width: w * scale, height: h * scale)
            let img = p.thumbnail(of: size, for: .mediaBox)
            if let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                // Paper is white even where the PDF leaves it transparent.
                let ctx = CGContext(data: nil, width: cg.width, height: cg.height, bitsPerComponent: 8, bytesPerRow: 0,
                                    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                ctx.setFillColor(.white)
                ctx.fill(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
                ctx.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
                if let flat = ctx.makeImage() { _ = writePNG(flat, to: name) }
            }
        }
        if FileManager.default.fileExists(atPath: outPath(name)) { result.image = name }
    }
    emit(result)
}

// MARK: Audio / video details

if type.conforms(to: .audiovisualContent) {
    result.kind = "media"
    let asset = AVURLAsset(url: url)
    let sem = DispatchSemaphore(value: 0)
    Task {
        if let d = try? await asset.load(.duration), d.isNumeric { result.duration = d.seconds }
        if let track = try? await asset.loadTracks(withMediaType: .video).first,
           let size = try? await track.load(.naturalSize), let t = try? await track.load(.preferredTransform) {
            let s = size.applying(t)
            result.width = Int(abs(s.width)); result.height = Int(abs(s.height))
        }
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 5)
}

// MARK: Everything else: Quick Look's thumbnail (video frames, Office, Keynote, fonts, …)

do {
    if result.kind == "none" { result.kind = "thumbnail" }
    let name = cacheName("png")
    if FileManager.default.fileExists(atPath: outPath(name)) { result.image = name; emit(result) }
    let req = QLThumbnailGenerator.Request(fileAt: url, size: CGSize(width: maxPx / 2, height: maxPx / 2),
                                           scale: 2, representationTypes: [.thumbnail, .icon])
    let sem = DispatchSemaphore(value: 0)
    QLThumbnailGenerator.shared.generateBestRepresentation(for: req) { rep, _ in
        if let cg = rep?.cgImage, writePNG(cg, to: name) { result.image = name }
        sem.signal()
    }
    if sem.wait(timeout: .now() + 15) == .timedOut { result.error = "Quick Look took too long" }
    emit(result)
}
