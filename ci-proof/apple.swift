// Decode two films with Apple's own video engine (what QuickTime and Safari use) and compare them frame by frame.
import AVFoundation
func frames(_ path: String) throws -> (AVAssetReader, AVAssetReaderTrackOutput) {
  let asset = AVURLAsset(url: URL(fileURLWithPath: path))
  let r = try AVAssetReader(asset: asset)
  let o = AVAssetReaderTrackOutput(track: asset.tracks(withMediaType: .video)[0],
    outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
  r.add(o); r.startReading(); return (r, o)
}
let a = CommandLine.arguments, (r1, o1) = try frames(a[1]), (r2, o2) = try frames(a[2])
var n = 0, worst = 0.0, times = true
while let x = o1.copyNextSampleBuffer(), let y = o2.copyNextSampleBuffer() {
  guard let p = CMSampleBufferGetImageBuffer(x), let q = CMSampleBufferGetImageBuffer(y) else { continue }
  if CMSampleBufferGetPresentationTimeStamp(x) != CMSampleBufferGetPresentationTimeStamp(y) { times = false }
  CVPixelBufferLockBaseAddress(p, .readOnly); CVPixelBufferLockBaseAddress(q, .readOnly)
  let P = CVPixelBufferGetBaseAddressOfPlane(p, 0)!.assumingMemoryBound(to: UInt8.self), Q = CVPixelBufferGetBaseAddressOfPlane(q, 0)!.assumingMemoryBound(to: UInt8.self)
  let s = CVPixelBufferGetBytesPerRowOfPlane(p, 0), t = CVPixelBufferGetBytesPerRowOfPlane(q, 0)
  var sum = 0, c = 0
  for j in stride(from: 0, to: CVPixelBufferGetHeightOfPlane(p, 0), by: 9) { for i in stride(from: 0, to: CVPixelBufferGetWidthOfPlane(p, 0), by: 7) { sum += abs(Int(P[j*s+i]) - Int(Q[j*t+i])); c += 1 } }
  worst = max(worst, Double(sum) / Double(c)); n += 1
  CVPixelBufferUnlockBaseAddress(p, .readOnly); CVPixelBufferUnlockBaseAddress(q, .readOnly)
}
print("frames \(n), same times \(times), worst average brightness difference \(worst) of 255, finished \(r1.status == .completed) \(r2.status == .completed)")
exit(n > 3000 && times && worst < 3 && r1.status == .completed && r2.status == .completed ? 0 : 1)
