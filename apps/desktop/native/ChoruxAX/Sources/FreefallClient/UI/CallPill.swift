import AppKit
import SwiftUI

/// Non-published animation state mutated inside `TimelineView` so 60fps liquid-plasma
/// waves never invalidate the surrounding SwiftUI view hierarchy.
public final class PlasmaAnimState {
    var time: Double = 0
    var smoothAmp: Double = 0.08
    var blueMix: Double = 0
    var readyMix: Double = 0
    var needMix: Double = 0
    var workMix: Double = 0
    var activeGlow: Double = 0
    var lastFrameDate: Date?

    func step(date: Date, callState: String, attention: String, muted: Bool, level: Double) {
        let dt: Double
        if let prev = lastFrameDate {
            dt = min(max(date.timeIntervalSince(prev), 1.0 / 120.0), 0.05)
        } else {
            dt = 1.0 / 60.0
        }
        lastFrameDate = date
        let scale = dt * 60.0

        let isSpeaking = callState == "speaking"
        let isThinking = callState == "thinking"
        let isConnecting = callState == "connecting"
        let isReady = attention == "ready"
        let isNeed = attention == "need_user"
        let isWork = attention == "working"
        let hasActiveState = isSpeaking || isReady || isNeed || isWork || isThinking || isConnecting

        let targetBlue = isSpeaking ? 1.0 : (isThinking ? 0.55 : (isConnecting ? 0.35 : (isWork ? 0.72 : 0.0)))
        let targetReady = isReady ? 1.0 : 0.0
        let targetNeed = isNeed ? 1.0 : 0.0
        let targetWork = isWork ? 1.0 : 0.0
        let targetGlow = hasActiveState ? 1.0 : 0.0

        let lerpColor = min(1.0, 0.08 * scale)
        blueMix += (targetBlue - blueMix) * lerpColor
        readyMix += (targetReady - readyMix) * lerpColor
        needMix += (targetNeed - needMix) * lerpColor
        workMix += (targetWork - workMix) * lerpColor
        activeGlow += (targetGlow - activeGlow) * min(1.0, 0.10 * scale)

        let idleBase =
            isSpeaking ? 0.46 :
            isNeed ? 0.40 :
            isReady ? 0.36 :
            isWork ? 0.24 :
            isThinking ? 0.22 :
            isConnecting ? 0.18 :
            muted ? 0.02 : 0.05
        let activeBoost = (!isSpeaking && attention.isEmpty) ? 0.0 : min(1.0, level * 1.45)
        let targetAmp = max(idleBase, activeBoost)
        smoothAmp += (targetAmp - smoothAmp) * min(1.0, 0.14 * scale)
        time += (0.022 + smoothAmp * 0.036) * scale
    }
}

/// Observable state for Chorux's MacBook Notch Dynamic Island / floating Liquid Glass call pill.
public final class CallPillModel: ObservableObject {
    @Published public var active: Bool = false
    @Published public var expanded: Bool = false
    @Published public var alwaysShow: Bool = false
    @Published public var callState: String = "listening"
    @Published public var muted: Bool = false
    @Published public var glideEnabled: Bool = false
    @Published public var statusText: String = ""
    @Published public var attention: String = ""
    @Published public var level: Double = 0
    @Published public var elapsedSec: Int = 0
    @Published public var botName: String = "Chorux"

    // Hardware notch geometry (updated on show / screen changes).
    @Published public var hasNotch: Bool = false
    @Published public var notchWidth: CGFloat = 209
    @Published public var notchHeight: CGFloat = 0

    public let anim = PlasmaAnimState()
    public var onAction: ((String) -> Void)?

    public init() {}

    public func apply(_ params: [String: Any]) {
        if let v = params["active"] as? Bool { active = v }
        if let v = params["alwaysShow"] as? Bool { alwaysShow = v }
        if let v = params["callState"] as? String { callState = v }
        if let v = params["muted"] as? Bool { muted = v }
        if let v = params["glideEnabled"] as? Bool { glideEnabled = v }
        if let v = params["statusText"] as? String { statusText = v }
        if let v = params["attention"] as? String { attention = v }
        if let v = (params["level"] as? NSNumber)?.doubleValue { level = max(0, min(1, v)) }
        if let v = (params["elapsedSec"] as? NSNumber)?.intValue { elapsedSec = max(0, v) }
        if let v = params["botName"] as? String, !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            botName = v.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
}

/// Real macOS frosted dark Liquid Glass backing (`NSVisualEffectView`), clipped to the island shape.
private struct DarkGlassBackdrop: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        view.appearance = NSAppearance(named: .darkAqua)
        view.isEmphasized = true
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.state = .active
    }
}

/// Compact non-activating floating panel with generous transparent shadow margins so glow
/// never clips to a hard rectangle. Mouse pass-through is managed dynamically by `CallPillController`.
final class CallPillPanel: NSPanel {
    init(frame: CGRect, movable: Bool) {
        super.init(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        level = .screenSaver
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        ignoresMouseEvents = true
        isReleasedWhenClosed = false
        becomesKeyOnlyIfNeeded = true
        isMovableByWindowBackground = movable
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        sharingType = .none
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// Apple Dynamic Island / Siri Notch silhouette: concave top shoulder fillets curving cleanly
/// out of the top hardware screen bezel, straight vertical sides, and smooth bottom corners.
public struct NotchIslandShape: Shape {
    public var earRadius: CGFloat
    public var bottomRadius: CGFloat

    public init(earRadius: CGFloat = 11, bottomRadius: CGFloat = 22) {
        self.earRadius = earRadius
        self.bottomRadius = bottomRadius
    }

    public func path(in rect: CGRect) -> Path {
        let e = min(earRadius, rect.width * 0.12)
        let r = min(bottomRadius, (rect.height - e) * 0.52, (rect.width - e * 2) * 0.45)
        let left = rect.minX + e
        let right = rect.maxX - e
        let top = rect.minY
        let bottom = rect.maxY

        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: top))
        p.addQuadCurve(to: CGPoint(x: left, y: top + e), control: CGPoint(x: left, y: top))
        p.addLine(to: CGPoint(x: left, y: bottom - r))
        p.addArc(
            center: CGPoint(x: left + r, y: bottom - r),
            radius: r,
            startAngle: .degrees(180),
            endAngle: .degrees(90),
            clockwise: true
        )
        p.addLine(to: CGPoint(x: right - r, y: bottom))
        p.addArc(
            center: CGPoint(x: right - r, y: bottom - r),
            radius: r,
            startAngle: .degrees(90),
            endAngle: .degrees(0),
            clockwise: true
        )
        p.addLine(to: CGPoint(x: right, y: top + e))
        p.addQuadCurve(to: CGPoint(x: rect.maxX, y: top), control: CGPoint(x: right, y: top))
        p.closeSubpath()
        return p
    }
}

private func mixRGB(_ a: Double, _ b: Double, _ t: Double) -> Double {
    a + (b - a) * t
}

private func makeColor(_ r: Double, _ g: Double, _ b: Double, _ a: Double) -> Color {
    Color(.sRGB, red: min(1, max(0, r / 255.0)), green: min(1, max(0, g / 255.0)), blue: min(1, max(0, b / 255.0)), opacity: min(1, max(0, a)))
}

private func wavePath(
    ox: CGFloat,
    oy: CGFloat,
    w: CGFloat,
    h: CGFloat,
    baseRise: Double,
    ampScale: Double,
    phase: Double,
    freqA: Double,
    freqB: Double,
    freqC: Double
) -> Path {
    let steps = 56
    let endX = ox + w + ox
    let bottomY = oy + h + oy
    var p = Path()
    p.move(to: CGPoint(x: 0, y: bottomY))
    for i in 0...steps {
        let u = Double(i) / Double(steps)
        let x = CGFloat(u) * endX
        let edgeDip = 0.72 + 0.28 * sin(u * .pi)
        let h1 = sin(u * .pi * freqA + phase)
        let h2 = sin(u * .pi * freqB - phase * 1.32 + 1.4) * 0.55
        let h3 = cos(u * .pi * freqC + phase * 0.78 + 2.7) * 0.32
        let wave = (h1 + h2 + h3) / 1.87
        let rise = Double(h) * (baseRise + ampScale * (0.5 + 0.5 * wave) * edgeDip)
        p.addLine(to: CGPoint(x: x, y: oy + h - CGFloat(rise)))
    }
    p.addLine(to: CGPoint(x: endX, y: bottomY))
    p.closeSubpath()
    return p
}

/// 1:1 SwiftUI/Metal port of `DotCallBar.tsx`'s 3-layer molten liquid-plasma wave engine.
/// Fades cleanly to near-invisible when nothing is happening so the dark Liquid Glass stays calm.
private struct PlasmaWaveLayersView: View {
    let anim: PlasmaAnimState
    let waveHeight: CGFloat
    let overscan: CGFloat = 14

    var body: some View {
        let t = anim.time
        let amp = anim.smoothAmp
        let b = anim.blueMix
        let rdy = anim.readyMix
        let need = anim.needMix
        let glowAlpha = anim.activeGlow

        var deepR = mixRGB(120, 18, b)
        var deepG = mixRGB(145, 94, b)
        var deepB = mixRGB(185, 255, b)
        deepR = mixRGB(deepR, 22, rdy)
        deepG = mixRGB(deepG, 163, rdy)
        deepB = mixRGB(deepB, 74, rdy)
        deepR = mixRGB(deepR, 245, need)
        deepG = mixRGB(deepG, 158, need)
        deepB = mixRGB(deepB, 11, need)

        var midR = mixRGB(186, 74, b)
        var midG = mixRGB(204, 178, b)
        var midB = mixRGB(230, 255, b)
        midR = mixRGB(midR, 74, rdy)
        midG = mixRGB(midG, 222, rdy)
        midB = mixRGB(midB, 128, rdy)
        midR = mixRGB(midR, 252, need)
        midG = mixRGB(midG, 211, need)
        midB = mixRGB(midB, 77, need)

        var coreR = mixRGB(220, 195, b)
        var coreG = mixRGB(230, 232, b)
        var coreB = mixRGB(246, 255, b)
        coreR = mixRGB(coreR, 210, rdy)
        coreG = mixRGB(coreG, 255, rdy)
        coreB = mixRGB(coreB, 225, rdy)
        coreR = mixRGB(coreR, 255, need)
        coreG = mixRGB(coreG, 244, need)
        coreB = mixRGB(coreB, 210, need)

        return ZStack(alignment: .bottom) {
            // Layer 1 (blur 13): Deep atmospheric swell + mid luminous wave
            Canvas { ctx, size in
                let w = max(1, size.width - overscan * 2)
                let h = waveHeight
                let oy = size.height - overscan - h
                ctx.blendMode = .plusLighter

                let p1 = wavePath(
                    ox: overscan, oy: oy, w: w, h: h,
                    baseRise: 0.28, ampScale: 0.24 + amp * 0.24,
                    phase: t * 0.9, freqA: 2.2, freqB: 4.1, freqC: 1.5
                )
                ctx.fill(
                    p1,
                    with: .linearGradient(
                        Gradient(stops: [
                            .init(color: makeColor(deepR, deepG, deepB, (0.68 + amp * 0.22) * glowAlpha), location: 0.0),
                            .init(color: makeColor(deepR, deepG, deepB, (0.30 + amp * 0.16) * glowAlpha), location: 0.52),
                            .init(color: .clear, location: 1.0),
                        ]),
                        startPoint: CGPoint(x: 0, y: size.height),
                        endPoint: CGPoint(x: 0, y: oy + h * 0.10)
                    )
                )

                let p2 = wavePath(
                    ox: overscan, oy: oy, w: w, h: h,
                    baseRise: 0.16, ampScale: 0.18 + amp * 0.18,
                    phase: t * 1.28 + 1.1, freqA: 3.0, freqB: 5.2, freqC: 2.1
                )
                ctx.fill(
                    p2,
                    with: .linearGradient(
                        Gradient(stops: [
                            .init(color: makeColor(midR, midG, midB, (0.64 + amp * 0.22) * glowAlpha), location: 0.0),
                            .init(color: makeColor(midR, midG, midB, (0.24 + amp * 0.16) * glowAlpha), location: 0.58),
                            .init(color: .clear, location: 1.0),
                        ]),
                        startPoint: CGPoint(x: 0, y: size.height),
                        endPoint: CGPoint(x: 0, y: oy + h * 0.34)
                    )
                )
            }
            .padding(-overscan)
            .blur(radius: 13)

            // Layer 2 (blur 5.5, screen): Creamy white core crest + curved cap refraction caustics
            Canvas { ctx, size in
                let w = max(1, size.width - overscan * 2)
                let h = waveHeight
                let oy = size.height - overscan - h
                ctx.blendMode = .plusLighter

                let p3 = wavePath(
                    ox: overscan, oy: oy, w: w, h: h,
                    baseRise: 0.05 + 0.025 * max(b, max(rdy, need)),
                    ampScale: 0.09 + amp * (0.11 + 0.03 * max(b, max(rdy, need))),
                    phase: t * 1.52 + 2.4, freqA: 2.6, freqB: 4.6, freqC: 3.3
                )
                ctx.fill(
                    p3,
                    with: .linearGradient(
                        Gradient(stops: [
                            .init(color: makeColor(255, 255, 255, (0.80 + amp * 0.16) * glowAlpha), location: 0.0),
                            .init(color: makeColor(coreR, coreG, coreB, (0.38 + amp * 0.16) * glowAlpha), location: 0.45),
                            .init(color: .clear, location: 1.0),
                        ]),
                        startPoint: CGPoint(x: 0, y: size.height),
                        endPoint: CGPoint(x: 0, y: oy + h * 0.56)
                    )
                )

                let capR = h * 0.72
                let centers = [
                    CGPoint(x: overscan + h * 0.42, y: oy + h * 0.90),
                    CGPoint(x: overscan + w - h * 0.42, y: oy + h * 0.90),
                ]
                for c in centers {
                    ctx.drawLayer { layer in
                        layer.translateBy(x: c.x, y: c.y)
                        layer.scaleBy(x: 1.18, y: 0.62)
                        let rect = CGRect(x: -capR, y: -capR, width: capR * 2, height: capR * 2)
                        layer.fill(
                            Path(ellipseIn: rect),
                            with: .radialGradient(
                                Gradient(stops: [
                                    .init(color: makeColor(255, 255, 255, (0.42 + amp * 0.18) * glowAlpha), location: 0.0),
                                    .init(color: makeColor(midR, midG, midB, (0.28 + amp * 0.16) * glowAlpha), location: 0.42),
                                    .init(color: makeColor(deepR, deepG, deepB, (0.12 + amp * 0.08) * glowAlpha), location: 0.75),
                                    .init(color: .clear, location: 1.0),
                                ]),
                                center: .zero,
                                startRadius: 2,
                                endRadius: capR
                            )
                        )
                    }
                }
            }
            .padding(-overscan)
            .blur(radius: 5.5)
            .blendMode(.screen)

            // Layer 3 (sharp): delicate 1.4pt bottom caustic specular hairline (active states only)
            Canvas { ctx, size in
                let rect = CGRect(x: 0, y: size.height - 1.4, width: size.width, height: 1.4)
                ctx.fill(
                    Path(rect),
                    with: .linearGradient(
                        Gradient(stops: [
                            .init(color: .clear, location: 0.0),
                            .init(color: makeColor(midR, midG, midB, (0.50 + amp * 0.24) * glowAlpha), location: 0.18),
                            .init(color: .white.opacity((0.76 + amp * 0.18) * glowAlpha), location: 0.50),
                            .init(color: makeColor(midR, midG, midB, (0.50 + amp * 0.24) * glowAlpha), location: 0.82),
                            .init(color: .clear, location: 1.0),
                        ]),
                        startPoint: CGPoint(x: 0, y: 0),
                        endPoint: CGPoint(x: size.width, y: 0)
                    )
                )
            }
        }
        .opacity(0.10 + 0.90 * glowAlpha)
        .allowsHitTesting(false)
    }
}

/// Monochrome dark frosted-glass circular button matching `.dot-call-glass-btn` in `bots.css`.
private struct GlassCircleButton: View {
    let systemName: String
    let tint: Color
    var fillOpacity: Double = 0.08
    var ringColor: Color? = nil
    let helpText: String
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(Color.white.opacity(hovered ? min(0.18, fillOpacity + 0.07) : fillOpacity))
                if let ring = ringColor {
                    Circle()
                        .stroke(ring.opacity(0.68), lineWidth: 1.0)
                } else {
                    Circle()
                        .stroke(
                            LinearGradient(
                                colors: [Color.white.opacity(hovered ? 0.26 : 0.16), Color.white.opacity(0.02)],
                                startPoint: .top,
                                endPoint: .bottom
                            ),
                            lineWidth: 0.65
                        )
                }
                Image(systemName: systemName)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tint)
            }
            .frame(width: 26, height: 26)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .help(helpText)
    }
}

private func fmtPillClock(_ totalSec: Int) -> String {
    let m = totalSec / 60
    let s = totalSec % 60
    return String(format: "%02d:%02d", m, s)
}

public struct CallPillView: View {
    @ObservedObject var model: CallPillModel

    static let padX: CGFloat = 72
    static let padBottom: CGFloat = 72
    static let trayHeight: CGFloat = 42
    static let earRadius: CGFloat = 11

    public init(model: CallPillModel) {
        self.model = model
    }

    private var accentColor: Color {
        if model.attention == "ready" { return makeColor(74, 222, 128, 1) }
        if model.attention == "need_user" { return makeColor(251, 191, 36, 1) }
        if model.callState == "speaking" { return makeColor(74, 178, 255, 1) }
        if model.attention == "working" { return makeColor(125, 211, 252, 1) }
        if model.callState == "error" { return makeColor(248, 113, 113, 1) }
        if model.muted { return makeColor(148, 163, 184, 1) }
        return makeColor(226, 232, 240, 0.78)
    }

    /// Zero white halo when quiet; clean colored ambient bloom only when speaking or alerting.
    private var ambientShadowColor: Color {
        if model.attention == "ready" { return makeColor(34, 197, 94, 0.36) }
        if model.attention == "need_user" { return makeColor(245, 158, 11, 0.38) }
        if model.callState == "speaking" { return makeColor(24, 108, 255, 0.40) }
        return .clear
    }

    private var displayTitle: String {
        let s = model.statusText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.isEmpty { return s }
        if model.attention == "ready" { return "Готово · включи микрофон" }
        if model.attention == "need_user" { return "Подойди, нужна помощь" }
        if model.callState == "speaking" { return "Говорит…" }
        if model.callState == "thinking" { return "Думает…" }
        if model.muted { return "Микрофон выкл" }
        return model.botName
    }

    private var controlsRow: some View {
        HStack(spacing: 7) {
            Button {
                model.onAction?("focusChorux")
            } label: {
                HStack(spacing: 6) {
                    Circle()
                        .fill(accentColor)
                        .frame(width: 6, height: 6)
                        .shadow(color: ambientShadowColor == .clear ? .clear : accentColor.opacity(0.75), radius: 3.5)

                    Text(fmtPillClock(model.elapsedSec))
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.68))
                        .fixedSize()

                    Text(displayTitle)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.92))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 4) {
                GlassCircleButton(
                    systemName: model.glideEnabled ? "cursorarrow.motionlines" : "cursorarrow",
                    tint: model.glideEnabled ? makeColor(147, 197, 253, 1) : Color.white.opacity(0.72),
                    fillOpacity: model.glideEnabled ? 0.14 : 0.07,
                    ringColor: model.glideEnabled ? makeColor(96, 165, 250, 0.65) : nil,
                    helpText: "Glide",
                    action: { model.onAction?("toggleGlide") }
                )

                GlassCircleButton(
                    systemName: model.muted ? "mic.slash.fill" : "mic.fill",
                    tint: model.attention == "ready"
                        ? makeColor(134, 239, 172, 1)
                        : model.muted
                            ? makeColor(252, 165, 165, 1)
                            : Color.white.opacity(0.88),
                    fillOpacity: model.attention == "ready" ? 0.16 : (model.muted ? 0.12 : 0.08),
                    ringColor: model.attention == "ready"
                        ? makeColor(74, 222, 128, 0.80)
                        : model.muted
                            ? makeColor(248, 113, 113, 0.40)
                            : nil,
                    helpText: model.muted ? "Включить микрофон" : "Выключить микрофон",
                    action: { model.onAction?("toggleMute") }
                )

                GlassCircleButton(
                    systemName: "xmark",
                    tint: makeColor(252, 165, 165, 0.90),
                    fillOpacity: 0.10,
                    ringColor: makeColor(248, 113, 113, 0.24),
                    helpText: "Завершить звонок",
                    action: { model.onAction?("hangup") }
                )
            }
        }
        .padding(.horizontal, 11)
        .frame(height: Self.trayHeight)
    }

    public var body: some View {
        if model.hasNotch {
            let bodyW = max(model.notchWidth + 76, 286)
            let shapeW = bodyW + Self.earRadius * 2
            let islandH = model.notchHeight + Self.trayHeight
            let shape = NotchIslandShape(earRadius: Self.earRadius, bottomRadius: 22)

            TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
                let _ = model.anim.step(
                    date: timeline.date,
                    callState: model.callState,
                    attention: model.attention,
                    muted: model.muted,
                    level: model.level
                )

                ZStack(alignment: .top) {
                    ZStack(alignment: .bottom) {
                        // True macOS dark Liquid Glass backdrop
                        DarkGlassBackdrop()
                            .clipShape(shape)
                            .overlay(shape.fill(makeColor(9, 12, 19, 0.72)))

                        // 3-layer molten plasma waves (silent & calm when idle, cobalt when speaking)
                        PlasmaWaveLayersView(anim: model.anim, waveHeight: Self.trayHeight + 12)
                            .clipShape(shape)

                        // Pure #000000 matte hardware notch fusion cap with smooth 12pt feather
                        VStack(spacing: 0) {
                            Color.black
                                .frame(height: model.notchHeight)
                            LinearGradient(
                                stops: [
                                    .init(color: .black, location: 0.0),
                                    .init(color: .black.opacity(0.62), location: 0.42),
                                    .init(color: .clear, location: 1.0),
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .frame(height: 12)
                            Spacer(minLength: 0)
                        }
                        .clipShape(shape)
                        .allowsHitTesting(false)

                        // Subtle inner specular rim only along lower rounded curve (no white outer glow)
                        shape
                            .stroke(
                                LinearGradient(
                                    stops: [
                                        .init(color: .clear, location: 0.0),
                                        .init(color: .clear, location: 0.48),
                                        .init(color: Color.white.opacity(0.10), location: 0.78),
                                        .init(color: Color.white.opacity(0.22), location: 1.0),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                ),
                                lineWidth: 0.65
                            )
                            .allowsHitTesting(false)

                        controlsRow
                            .frame(width: bodyW)
                    }
                    .frame(width: shapeW, height: islandH)
                    .shadow(color: Color.black.opacity(0.45), radius: 10, x: 0, y: 4)
                    .shadow(
                        color: ambientShadowColor,
                        radius: ambientShadowColor == .clear ? 0 : 16,
                        x: 0,
                        y: ambientShadowColor == .clear ? 0 : 6
                    )
                    .scaleEffect(x: model.expanded ? 1.0 : 0.78, y: model.expanded ? 1.0 : 0.40, anchor: .top)
                    .opacity(model.expanded ? 1.0 : 0.0)
                    .animation(.spring(response: 0.30, dampingFraction: 0.84), value: model.expanded)
                }
                .frame(width: shapeW + Self.padX * 2, height: islandH + Self.padBottom, alignment: .top)
            }
        } else {
            // Non-notch displays: sleek compact mini-capsule clone of DotCallBar (288x42)
            let capsuleW: CGFloat = 288
            let capsuleH: CGFloat = Self.trayHeight
            let shape = Capsule(style: .continuous)

            TimelineView(.animation(minimumInterval: 1.0 / 60.0)) { timeline in
                let _ = model.anim.step(
                    date: timeline.date,
                    callState: model.callState,
                    attention: model.attention,
                    muted: model.muted,
                    level: model.level
                )

                ZStack {
                    ZStack {
                        DarkGlassBackdrop()
                            .clipShape(shape)
                            .overlay(shape.fill(makeColor(9, 12, 19, 0.74)))

                        PlasmaWaveLayersView(anim: model.anim, waveHeight: capsuleH)
                            .clipShape(shape)

                        shape
                            .stroke(
                                LinearGradient(
                                    colors: [Color.white.opacity(0.24), Color.white.opacity(0.04), Color.white.opacity(0.14)],
                                    startPoint: .top,
                                    endPoint: .bottom
                                ),
                                lineWidth: 0.65
                            )
                            .allowsHitTesting(false)

                        controlsRow
                    }
                    .frame(width: capsuleW, height: capsuleH)
                    .shadow(color: Color.black.opacity(0.45), radius: 10, x: 0, y: 4)
                    .shadow(
                        color: ambientShadowColor,
                        radius: ambientShadowColor == .clear ? 0 : 16,
                        x: 0,
                        y: ambientShadowColor == .clear ? 0 : 6
                    )
                    .scaleEffect(model.expanded ? 1.0 : 0.84)
                    .opacity(model.expanded ? 1.0 : 0.0)
                    .animation(.spring(response: 0.28, dampingFraction: 0.84), value: model.expanded)
                }
                .frame(width: capsuleW + Self.padX * 2, height: capsuleH + Self.padBottom)
            }
        }
    }
}

/// Manages visibility, hardware notch attachment, stale-heartbeat protection, and dynamic
/// click-through margins so the 72pt transparent glow area never eats clicks outside the island.
public final class CallPillController {
    public let model = CallPillModel()
    private let headless: Bool
    private var panel: CallPillPanel?
    private var pollTimer: Timer?
    private var hoverTimer: Timer?
    private var hideWork: DispatchWorkItem?
    private var screenObserver: NSObjectProtocol?
    private var lastIsNotch: Bool?
    private var lastUpdateAt: Date = .distantPast
    private var currentInteractiveRect: CGRect = .zero
    public var onAction: ((String) -> Void)?

    public init(headless: Bool) {
        self.headless = headless
        model.onAction = { [weak self] action in
            self?.onAction?(action)
        }
    }

    public var windowNumber: Int? {
        guard !headless else { return nil }
        var num: Int?
        if Thread.isMainThread {
            num = panel?.windowNumber
        } else {
            let sem = DispatchSemaphore(value: 0)
            DispatchQueue.main.async {
                num = self.panel?.windowNumber
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 0.1)
        }
        return num
    }

    public func update(params: [String: Any]) {
        guard !headless else { return }
        DispatchQueue.main.async {
            self.lastUpdateAt = Date()
            self.model.apply(params)
            if !self.model.active {
                self.model.alwaysShow = false
                self.model.attention = ""
                self.model.statusText = ""
                self.stopPollingOnMain()
                self.dismissAnimatedOnMain(forceOrderOut: true)
                return
            }
            self.syncGeometryAndPanelOnMain()
            self.syncVisibilityOnMain()
            self.startPollingOnMain()
        }
    }

    public func hide() {
        guard !headless else { return }
        DispatchQueue.main.async {
            self.model.active = false
            self.model.alwaysShow = false
            self.model.attention = ""
            self.model.statusText = ""
            self.stopPollingOnMain()
            self.dismissAnimatedOnMain(forceOrderOut: true)
        }
    }

    private func computeGeometry() -> (hasNotch: Bool, notchWidth: CGFloat, notchHeight: CGFloat, panelFrame: CGRect, hitFrame: CGRect) {
        let screen = NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 })
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let screen else {
            let pf = CGRect(x: 420, y: 740, width: 432, height: 114)
            return (false, 209, 0, pf, pf.insetBy(dx: CallPillView.padX, dy: 30))
        }
        let notchH = screen.safeAreaInsets.top
        if notchH > 0 {
            let notchLeft: CGFloat
            let notchRight: CGFloat
            if let auxL = screen.auxiliaryTopLeftArea, let auxR = screen.auxiliaryTopRightArea, auxR.minX > auxL.maxX {
                notchLeft = auxL.maxX
                notchRight = auxR.minX
            } else {
                notchLeft = screen.frame.midX - 104.5
                notchRight = screen.frame.midX + 104.5
            }
            let notchW = max(140, notchRight - notchLeft)
            let notchCenterX = (notchLeft + notchRight) / 2.0
            let bodyW = max(notchW + 76, 286)
            let shapeW = bodyW + CallPillView.earRadius * 2
            let islandH = notchH + CallPillView.trayHeight
            let panelW = shapeW + CallPillView.padX * 2
            let panelH = islandH + CallPillView.padBottom
            let panelX = notchCenterX - panelW / 2.0
            let panelY = screen.frame.maxY - panelH
            let panelFrame = CGRect(x: panelX, y: panelY, width: panelW, height: panelH)
            let hitFrame = CGRect(
                x: notchCenterX - shapeW / 2.0,
                y: screen.frame.maxY - islandH,
                width: shapeW,
                height: islandH
            )
            return (true, notchW, notchH, panelFrame, hitFrame)
        } else {
            let capsuleW: CGFloat = 288
            let capsuleH: CGFloat = CallPillView.trayHeight
            let panelW = capsuleW + CallPillView.padX * 2
            let panelH = capsuleH + CallPillView.padBottom
            let vf = screen.visibleFrame
            let panelX = vf.midX - panelW / 2.0
            let panelY = vf.maxY - panelH + 14
            let panelFrame = CGRect(x: panelX, y: panelY, width: panelW, height: panelH)
            let hitFrame = CGRect(
                x: panelFrame.midX - capsuleW / 2.0,
                y: panelFrame.midY - capsuleH / 2.0,
                width: capsuleW,
                height: capsuleH
            )
            return (false, 209, 0, panelFrame, hitFrame)
        }
    }

    private func syncGeometryAndPanelOnMain() {
        let g = computeGeometry()
        model.hasNotch = g.hasNotch
        model.notchWidth = g.notchWidth
        model.notchHeight = g.notchHeight
        currentInteractiveRect = g.hitFrame

        if screenObserver == nil {
            screenObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.syncGeometryAndPanelOnMain()
            }
        }

        if let existing = panel, lastIsNotch == g.hasNotch {
            if g.hasNotch {
                existing.setFrame(g.panelFrame, display: true)
            } else {
                // Keep hitFrame centered on movable non-notch panel.
                let f = existing.frame
                currentInteractiveRect = CGRect(x: f.midX - 144, y: f.midY - CallPillView.trayHeight / 2.0, width: 288, height: CallPillView.trayHeight)
            }
            return
        }

        panel?.orderOut(nil)
        lastIsNotch = g.hasNotch
        let p = CallPillPanel(frame: g.panelFrame, movable: !g.hasNotch)
        let host = NSHostingView(rootView: CallPillView(model: model))
        p.contentView = host
        panel = p
    }

    private func dismissAnimatedOnMain(forceOrderOut: Bool = false) {
        hideWork?.cancel()
        model.expanded = false
        panel?.ignoresMouseEvents = true
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            if forceOrderOut || !self.model.active || !self.shouldShowOnMain() {
                self.panel?.orderOut(nil)
                self.panel?.ignoresMouseEvents = true
            }
        }
        hideWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22, execute: work)
    }

    private func shouldShowOnMain() -> Bool {
        guard model.active else { return false }
        let front = Apps.frontmost
        let bid = front?.bundleIdentifier?.lowercased() ?? ""
        let name = front?.localizedName?.lowercased() ?? ""
        let isChoruxFront = bid.contains("chorux") || name.contains("chorux")
        return model.alwaysShow || !isChoruxFront
    }

    private func startPollingOnMain() {
        if pollTimer == nil {
            let t = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
                self?.syncVisibilityOnMain()
            }
            RunLoop.main.add(t, forMode: .common)
            pollTimer = t
        }
        if hoverTimer == nil {
            let ht = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
                self?.syncHitTestOnMain()
            }
            RunLoop.main.add(ht, forMode: .common)
            hoverTimer = ht
        }
    }

    private func stopPollingOnMain() {
        pollTimer?.invalidate()
        pollTimer = nil
        hoverTimer?.invalidate()
        hoverTimer = nil
    }

    private func syncHitTestOnMain() {
        guard let panel, panel.isVisible, model.active, model.expanded else {
            panel?.ignoresMouseEvents = true
            return
        }
        if !model.hasNotch {
            let f = panel.frame
            currentInteractiveRect = CGRect(x: f.midX - 144, y: f.midY - CallPillView.trayHeight / 2.0, width: 288, height: CallPillView.trayHeight)
        }
        let mouse = NSEvent.mouseLocation
        let overIsland = currentInteractiveRect.insetBy(dx: -2, dy: -2).contains(mouse)
        if panel.ignoresMouseEvents == overIsland {
            panel.ignoresMouseEvents = !overIsland
        }
    }

    private func syncVisibilityOnMain() {
        // Stale heartbeat watchdog: never stay stuck if server crashed or dropped call without active=false.
        if model.active && Date().timeIntervalSince(lastUpdateAt) > 35.0 {
            model.active = false
            model.alwaysShow = false
            model.attention = ""
            model.statusText = ""
            stopPollingOnMain()
            dismissAnimatedOnMain(forceOrderOut: true)
            return
        }

        guard let panel, shouldShowOnMain() else {
            dismissAnimatedOnMain(forceOrderOut: !model.active)
            return
        }

        hideWork?.cancel()
        hideWork = nil
        if model.hasNotch {
            let g = computeGeometry()
            currentInteractiveRect = g.hitFrame
            panel.setFrame(g.panelFrame, display: true)
        }
        if !panel.isVisible {
            panel.orderFrontRegardless()
        }
        if !model.expanded {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.model.active, self.shouldShowOnMain() else { return }
                self.model.expanded = true
            }
        }
    }
}
