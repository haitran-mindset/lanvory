import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import VideoToolbox

struct StartConfig: Decodable {
  let sourceId: String
  let width: Int?
  let height: Int?
  let fps: Int?
  let bitrate: Int?
  let contentMode: String?
}

struct ControlMessage: Decodable {
  let start: StartConfig?
  let bitrate: Int?
  let keyframe: Bool?
  let stop: Bool?
}

final class CaptureEngine: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  private let outputLock = NSLock()
  private let stateLock = NSLock()
  private var stream: SCStream?
  private var compressionSession: VTCompressionSession?
  private var forceKeyframe = false
  private var encWidth: Int32 = 1920
  private var encHeight: Int32 = 1080
  private var targetFPS: Int = 60
  private var stopped = false

  func start(config: StartConfig) async throws {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    let filter: SCContentFilter
    var sourceWidth = 1920
    var sourceHeight = 1080

    if config.sourceId.hasPrefix("window:") {
      let parts = config.sourceId.split(separator: ":")
      let winID = parts.count >= 2 ? UInt32(parts[1]) : nil
      guard let window = content.windows.first(where: { $0.windowID == winID }) else {
        throw NSError(domain: "LanvoryScreenCapture", code: 2, userInfo: [NSLocalizedDescriptionKey: "Window not found"])
      }
      filter = SCContentFilter(desktopIndependentWindow: window)
      sourceWidth = max(2, Int(window.frame.width) * 2)
      sourceHeight = max(2, Int(window.frame.height) * 2)
    } else {
      let parts = config.sourceId.split(separator: ":")
      let dispID = parts.count >= 2 ? CGDirectDisplayID(parts[1]) : CGDirectDisplayID(config.sourceId)
      let display = content.displays.first(where: { $0.displayID == dispID }) ?? content.displays.first
      guard let targetDisplay = display else {
        throw NSError(domain: "LanvoryScreenCapture", code: 1, userInfo: [NSLocalizedDescriptionKey: "Display not found"])
      }
      filter = SCContentFilter(display: targetDisplay, excludingWindows: [])
      sourceWidth = max(2, Int(targetDisplay.width) * 2)
      sourceHeight = max(2, Int(targetDisplay.height) * 2)
    }

    let maxW = config.width ?? (config.contentMode == "motion" ? 2560 : 3840)
    let maxH = config.height ?? (config.contentMode == "motion" ? 1440 : 2160)
    let scale = min(1.0, min(Double(maxW) / Double(sourceWidth), Double(maxH) / Double(sourceHeight)))
    let w = max(2, Int(Double(sourceWidth) * scale) & ~1)
    let h = max(2, Int(Double(sourceHeight) * scale) & ~1)
    encWidth = Int32(w)
    encHeight = Int32(h)
    targetFPS = max(12, min(60, config.fps ?? (config.contentMode == "text" ? 30 : 60)))

    try setupVideoToolbox(width: encWidth, height: encHeight, fps: targetFPS, bitrate: config.bitrate ?? 6_000_000)

    let scConfig = SCStreamConfiguration()
    scConfig.width = w
    scConfig.height = h
    scConfig.pixelFormat = kCVPixelFormatType_32BGRA
    scConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(targetFPS))
    scConfig.queueDepth = 3
    scConfig.showsCursor = true

    let scStream = SCStream(filter: filter, configuration: scConfig, delegate: self)
    try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "lanvory.screencapture.video", qos: .userInteractive))
    self.stream = scStream
    try await scStream.startCapture()
  }

  private func setupVideoToolbox(width: Int32, height: Int32, fps: Int, bitrate: Int) throws {
    var session: VTCompressionSession?
    let callback: VTCompressionOutputCallback = { refcon, _, status, _, sampleBuffer in
      guard status == noErr, let refcon, let sampleBuffer else { return }
      let engine = Unmanaged<CaptureEngine>.fromOpaque(refcon).takeUnretainedValue()
      engine.handleEncodedSample(sampleBuffer)
    }
    let err = VTCompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      width: width,
      height: height,
      codecType: kCMVideoCodecType_H264,
      encoderSpecification: nil,
      imageBufferAttributes: nil,
      compressedDataAllocator: nil,
      outputCallback: callback,
      refcon: Unmanaged.passUnretained(self).toOpaque(),
      compressionSessionOut: &session
    )
    guard err == noErr, let session else {
      throw NSError(domain: "LanvoryScreenCapture", code: Int(err), userInfo: [NSLocalizedDescriptionKey: "VTCompressionSessionCreate failed"])
    }
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Main_AutoLevel)
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 2))
    VTCompressionSessionPrepareToEncodeFrames(session)
    self.compressionSession = session
  }

  func setBitrate(_ bps: Int) {
    stateLock.lock()
    let session = compressionSession
    stateLock.unlock()
    guard let session else { return }
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bps))
  }

  func requestKeyframe() {
    stateLock.lock()
    forceKeyframe = true
    stateLock.unlock()
  }

  func stop() {
    stateLock.lock()
    if stopped {
      stateLock.unlock()
      return
    }
    stopped = true
    let scStream = stream
    let session = compressionSession
    stream = nil
    compressionSession = nil
    stateLock.unlock()

    if let scStream {
      Task { try? await scStream.stopCapture() }
    }
    if let session {
      VTCompressionSessionInvalidate(session)
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    stop()
    exit(0)
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, CMSampleBufferDataIsReady(sampleBuffer), let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
      return
    }
    stateLock.lock()
    let session = compressionSession
    let shouldForceKeyframe = forceKeyframe
    forceKeyframe = false
    stateLock.unlock()
    guard let session else { return }

    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let duration = CMSampleBufferGetDuration(sampleBuffer)
    var properties: CFDictionary?
    if shouldForceKeyframe {
      properties = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
    }
    VTCompressionSessionEncodeFrame(
      session,
      imageBuffer: imageBuffer,
      presentationTimeStamp: pts,
      duration: duration,
      frameProperties: properties,
      sourceFrameRefcon: nil,
      infoFlagsOut: nil
    )
  }

  private func buildAvcC(formatDesc: CMFormatDescription) -> Data? {
    var spsPtr: UnsafePointer<UInt8>?
    var spsSize = 0
    var ppsPtr: UnsafePointer<UInt8>?
    var ppsSize = 0
    var count = 0
    guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(formatDesc, parameterSetIndex: 0, parameterSetPointerOut: &spsPtr, parameterSetSizeOut: &spsSize, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil) == noErr,
          count >= 2,
          CMVideoFormatDescriptionGetH264ParameterSetAtIndex(formatDesc, parameterSetIndex: 1, parameterSetPointerOut: &ppsPtr, parameterSetSizeOut: &ppsSize, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil) == noErr,
          let spsPtr, let ppsPtr, spsSize >= 4, ppsSize >= 1 else {
      return nil
    }
    let sps = Data(bytes: spsPtr, count: spsSize)
    let pps = Data(bytes: ppsPtr, count: ppsSize)
    var avcC = Data()
    avcC.append(1) // configurationVersion
    avcC.append(sps[1]) // AVCProfileIndication
    avcC.append(sps[2]) // profile_compatibility
    avcC.append(sps[3]) // AVCLevelIndication
    avcC.append(0xff) // lengthSizeMinusOne = 3 (4-byte length prefix)
    avcC.append(0xe1) // numOfSequenceParameterSets = 1
    var spsLen = UInt16(sps.count).bigEndian
    avcC.append(Data(bytes: &spsLen, count: 2))
    avcC.append(sps)
    avcC.append(1) // numOfPictureParameterSets = 1
    var ppsLen = UInt16(pps.count).bigEndian
    avcC.append(Data(bytes: &ppsLen, count: 2))
    avcC.append(pps)
    return avcC
  }

  private func handleEncodedSample(_ sampleBuffer: CMSampleBuffer) {
    guard CMSampleBufferDataIsReady(sampleBuffer), let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
      return
    }
    var isKeyframe = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
       let first = attachments.first,
       let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
      isKeyframe = !notSync
    }

    var descData = Data()
    if isKeyframe, let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer), let avcC = buildAvcC(formatDesc: formatDesc) {
      descData = avcC
    }

    var totalLen = 0
    var dataPtr: UnsafeMutablePointer<Int8>?
    guard CMBlockBufferGetDataPointer(blockBuffer, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLen, dataPointerOut: &dataPtr) == noErr,
          totalLen > 0 else {
      return
    }
    var payload = Data(count: totalLen)
    let copyStatus = payload.withUnsafeMutableBytes { dst -> OSStatus in
      guard let base = dst.baseAddress else { return -1 }
      return CMBlockBufferCopyDataBytes(blockBuffer, atOffset: 0, dataLength: totalLen, destination: base)
    }
    guard copyStatus == noErr else { return }

    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let tsUs = pts.isNumeric ? Int64(CMTimeGetSeconds(pts) * 1_000_000) : 0

    var header = Data(capacity: 20)
    header.append(0x4c) // 'L'
    header.append(isKeyframe ? 0x01 : 0x00)
    var wBE = UInt16(encWidth).bigEndian
    var hBE = UInt16(encHeight).bigEndian
    var tsBE = tsUs.bigEndian
    var descLenBE = UInt16(descData.count).bigEndian
    var dataLenBE = UInt32(payload.count).bigEndian
    header.append(Data(bytes: &wBE, count: 2))
    header.append(Data(bytes: &hBE, count: 2))
    header.append(Data(bytes: &tsBE, count: 8))
    header.append(Data(bytes: &descLenBE, count: 2))
    header.append(Data(bytes: &dataLenBE, count: 4))

    outputLock.lock()
    FileHandle.standardOutput.write(header)
    if !descData.isEmpty {
      FileHandle.standardOutput.write(descData)
    }
    FileHandle.standardOutput.write(payload)
    outputLock.unlock()
  }
}

let engine = CaptureEngine()
let decoder = JSONDecoder()

guard let firstLine = readLine(),
      let firstData = firstLine.data(using: .utf8),
      let firstMsg = try? decoder.decode(ControlMessage.self, from: firstData),
      let startConfig = firstMsg.start else {
  exit(1)
}

Task {
  do {
    try await engine.start(config: startConfig)
  } catch {
    fputs("lanvory-screen-capture: \(error)\n", stderr)
    exit(1)
  }
}

DispatchQueue.global(qos: .utility).async {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let msg = try? decoder.decode(ControlMessage.self, from: data) else {
      continue
    }
    if msg.stop == true {
      engine.stop()
      exit(0)
    }
    if let bps = msg.bitrate, bps > 0 {
      engine.setBitrate(bps)
    }
    if msg.keyframe == true {
      engine.requestKeyframe()
    }
  }
  engine.stop()
  exit(0)
}

dispatchMain()
