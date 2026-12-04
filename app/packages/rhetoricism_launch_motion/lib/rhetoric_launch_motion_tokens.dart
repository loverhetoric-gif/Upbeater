// 自動生成：tokens/launch-motion.json から tools/gen-launch-motion.mjs が作る。手で書き換えない
class RILaunchKey {
  final double t;
  final List<double> v;
  final String? e;
  const RILaunchKey(this.t, this.v, this.e);
}

/// 色は 0xRRGGBB
class RILaunchPalette {
  final int ground, text, square, dot, lInsideIcon;
  const RILaunchPalette(this.ground, this.text, this.square, this.dot, this.lInsideIcon);
}

class RILaunchGlyph {
  final double tx, ty, sx, sy;
  final String d;
  const RILaunchGlyph(this.tx, this.ty, this.sx, this.sy, this.d);
}

/// 時刻の表（秒）。全編版 full と短縮版 short は、この表だけが違う
class RILaunchTimeline {
  final String name;
  final double completeAt;
  final List<RILaunchKey> outline, square, dotFade, dot, letterIn;
  final double travelStart, travelDuration;
  const RILaunchTimeline({
    required this.name,
    required this.completeAt,
    required this.outline,
    required this.square,
    required this.dotFade,
    required this.dot,
    required this.letterIn,
    required this.travelStart,
    required this.travelDuration,
  });
}

class RILaunchTokens {
  static const String sourceCommit = "724883f2d45dfb1e8645b0bd3d32cb8b3b7906ec";
  /// 全編版（約 5.2s。Web サイトの TOP）
  static const RILaunchTimeline full = RILaunchTimeline(
    name: "full",
    completeAt: 5.15,
    outline: [
      RILaunchKey(0.2, [1.0, 1.0], "standard"),
      RILaunchKey(1.0, [0.0, 1.0], null),
      RILaunchKey(1.25, [0.0, 1.0], null),
      RILaunchKey(1.55, [0.0, 0.0], null),
    ],
    square: [
      RILaunchKey(0.8, [0.0], "inOut"),
      RILaunchKey(1.45, [1.0], null),
    ],
    dotFade: [
      RILaunchKey(1.5, [0.0], null),
      RILaunchKey(1.56, [1.0], null),
    ],
    dot: [
      RILaunchKey(1.5, [-19.3, -753.612, 0.667], "fall"),
      RILaunchKey(1.85, [-19.3, -44.2, 0.667], "rise"),
      RILaunchKey(1.97, [-19.3, -129.32944, 0.667], "fall"),
      RILaunchKey(2.09, [-19.3, -44.2, 0.667], "rise"),
      RILaunchKey(2.16, [-19.3, -72.57648, 0.667], "fall"),
      RILaunchKey(2.23, [-19.3, -44.2, 0.667], null),
      RILaunchKey(3.15, [-19.3, -44.2, 0.667], "standard"),
      RILaunchKey(4.05, [0.0, 0.0, 1.0], null),
    ],
    letterIn: [
      RILaunchKey(2.4, [0.0, 60.0], "out"),
      RILaunchKey(2.95, [1.0, 0.0], null),
    ],
    travelStart: 3.15,
    travelDuration: 2.0,
  );
  /// 短縮版（約 3.4s。アプリの起動画面）
  static const RILaunchTimeline short = RILaunchTimeline(
    name: "short",
    completeAt: 3.4,
    outline: [
      RILaunchKey(0.0, [0.0, 0.0], null),
    ],
    square: [
      RILaunchKey(0.0, [0.0], "inOut"),
      RILaunchKey(0.6, [1.0], null),
    ],
    dotFade: [
      RILaunchKey(0.5, [0.0], null),
      RILaunchKey(0.56, [1.0], null),
    ],
    dot: [
      RILaunchKey(0.5, [-19.3, -753.612, 0.667], "fall"),
      RILaunchKey(0.9, [-19.3, -44.2, 0.667], "rise"),
      RILaunchKey(1.04, [-19.3, -129.32944, 0.667], "fall"),
      RILaunchKey(1.18, [-19.3, -44.2, 0.667], "rise"),
      RILaunchKey(1.27, [-19.3, -72.57648, 0.667], "fall"),
      RILaunchKey(1.36, [-19.3, -44.2, 0.667], null),
      RILaunchKey(2.1, [-19.3, -44.2, 0.667], "standard"),
      RILaunchKey(2.9, [0.0, 0.0, 1.0], null),
    ],
    letterIn: [
      RILaunchKey(1.45, [0.0, 60.0], "out"),
      RILaunchKey(2.0, [1.0, 0.0], null),
    ],
    travelStart: 2.1,
    travelDuration: 1.3,
  );
  /// 起動画面：完成して準備も済んだら holdAfter 秒止め、fadeOut 秒で溶ける
  static const double holdAfter = 0.4, fadeOut = 0.3;
  static const List<double> viewBox = [-2735.26, -2910.53, 11270.0, 7043.75];
  static const Map<String, List<double>> easing = {
    "standard": [0.65, 0.0, 0.35, 1.0],
    "out": [0.22, 1.0, 0.36, 1.0],
    "inOut": [0.42, 0.0, 0.58, 1.0],
    "fall": [0.55, 0.0, 1.0, 0.45],
    "rise": [0.0, 0.55, 0.45, 1.0],
  };
  static const Map<String, RILaunchPalette> palette = {
    "dark": RILaunchPalette(0x141414, 0xF4F2EE, 0xF4F2EE, 0xC8321E, 0x141414),
    "light": RILaunchPalette(0xFAFAFA, 0x141414, 0x141414, 0xD3341F, 0xF4F2EE),
  };
  static const double iconLeft = -1271.293, iconTop = 44.693, iconSide = 1133.3;
  static const double centerX = 2899.74, centerY = 611.34, introScale = 2.2;
  static const double coverX = -60000.0, coverY = -6000.0, coverHeight = 14000.0;
  static const double outlineWidth = 16.0;
  static const double dotCX = -460.983, dotCY = 855.002, dotR = 84.997;
  static const double periodCX = 6985.766, periodCY = 855.0, periodR = 85.0;
  static const String lPath = "M180 0V1490H370V168H1060V0Z";
  static const double lTX = 100.0, lTY = 940.0, lScale = 0.445822;
  static const double inIconLX = 252.35, inIconLY = 725.68, inIconLScale = 0.302734;
  static const double iconScaleBase = 704.643, iconLeftShift = -137.993, wordShiftBase = 7070.766, lHeadX = 180.25;
  static const double mergeBand = 260.0;
  static const int travelSamples = 60;
  static const List<RILaunchGlyph> glyphs = [
    RILaunchGlyph(681.703, 940.0, 0.445822, -0.445822, "M784 -20Q593 -20 443.5 72.5Q294 165 208.0 336.5Q122 508 122 744Q122 981 208.0 1152.5Q294 1324 443.5 1417.0Q593 1510 784 1510Q975 1510 1124.0 1417.0Q1273 1324 1358.5 1152.5Q1444 981 1444 744Q1444 508 1358.5 336.5Q1273 165 1124.0 72.5Q975 -20 784 -20ZM784 156Q917 156 1024.5 223.5Q1132 291 1195.5 422.5Q1259 554 1259 744Q1259 936 1195.5 1067.5Q1132 1199 1024.5 1266.5Q917 1334 784 1334Q650 1334 542.0 1266.0Q434 1198 370.5 1066.5Q307 935 307 744Q307 554 370.5 423.0Q434 292 542.0 224.0Q650 156 784 156Z"),
    RILaunchGlyph(1440.391, 940.0, 0.445822, -0.445822, "M600 0 52 1490H252L567 606Q594 530 634.5 403.0Q675 276 729 90H692Q746 281 786.0 405.5Q826 530 852 606L1159 1490H1361L819 0Z"),
    RILaunchGlyph(2161.641, 940.0, 0.445822, -0.445822, "M180 0V1490H1088V1322H370V836H1039V668H370V168H1097V0Z"),
    RILaunchGlyph(2981.766, 940.0, 1.0, -1.0, "M103 0V525H145V303H137Q137 417 188.0 473.0Q239 529 353 529H371V481H343Q250 481 203.0 433.5Q156 386 156 294V0Z"),
    RILaunchGlyph(3358.75, 940.0, 1.0, -1.0, "M103 0V730H156V340L137 306Q137 375 158.5 427.5Q180 480 224.0 509.5Q268 539 335 539H337Q435 539 485.0 477.5Q535 416 535 310V0H481V322Q481 398 440.0 444.0Q399 490 324 490Q247 490 201.5 441.5Q156 393 156 315V0Z"),
    RILaunchGlyph(3969.75, 940.0, 1.0, -1.0, "M317 -17Q250 -17 201.0 6.5Q152 30 121.0 69.5Q90 109 74.5 158.5Q59 208 59 259V269Q59 321 74.5 369.0Q90 417 121.5 456.5Q153 496 200.5 518.5Q248 541 311 541Q391 541 445.5 505.5Q500 470 528.0 413.0Q556 356 556 293V257H84V301H521L505 281Q505 342 482.5 390.0Q460 438 416.5 465.5Q373 493 311 493Q244 493 199.0 462.0Q154 431 131.5 379.0Q109 327 109 264Q109 201 131.5 148.5Q154 96 200.0 63.5Q246 31 317 31Q393 31 439.5 66.0Q486 101 496 150H548Q537 101 506.0 63.0Q475 25 427.5 4.0Q380 -17 317 -17Z"),
    RILaunchGlyph(4554.75, 940.0, 1.0, -1.0, "M278 -5Q229 -5 192.0 9.5Q155 24 135.0 59.0Q115 94 115 153V696H167V144Q167 96 193.5 69.5Q220 43 267 43H365V-5ZM15 482V525H365V482Z"),
    RILaunchGlyph(4946.75, 940.0, 1.0, -1.0, "M331 -17Q265 -17 214.0 7.0Q163 31 128.5 70.0Q94 109 76.5 157.5Q59 206 59 257V267Q59 319 77.0 368.0Q95 417 130.0 456.0Q165 495 215.5 518.0Q266 541 331 541Q395 541 445.5 518.0Q496 495 531.0 456.0Q566 417 584.5 368.0Q603 319 603 267V257Q603 206 585.0 157.5Q567 109 532.5 70.0Q498 31 447.5 7.0Q397 -17 331 -17ZM331 32Q401 32 449.5 64.0Q498 96 523.5 148.5Q549 201 549 262Q549 325 523.0 377.5Q497 430 448.5 461.5Q400 493 331 493Q263 493 213.5 461.5Q164 430 138.0 377.5Q112 325 112 262Q112 201 137.5 148.5Q163 96 212.0 64.0Q261 32 331 32Z"),
    RILaunchGlyph(5587.75, 940.0, 1.0, -1.0, "M103 0V525H145V303H137Q137 417 188.0 473.0Q239 529 353 529H371V481H343Q250 481 203.0 433.5Q156 386 156 294V0Z"),
    RILaunchGlyph(5964.75, 940.0, 1.0, -1.0, "M131 0V525H185V0ZM44 479V525H185V479ZM136 635Q115 635 104.0 646.5Q93 658 93 676Q93 695 104.0 707.0Q115 719 137 719Q158 719 169.0 707.0Q180 695 180 676Q180 658 169.5 646.5Q159 635 136 635Z"),
    RILaunchGlyph(6233.75, 940.0, 1.0, -1.0, "M318 -17Q253 -17 204.5 7.0Q156 31 123.5 71.0Q91 111 75.0 160.0Q59 209 59 259V269Q59 320 75.0 369.0Q91 418 123.5 456.5Q156 495 204.5 518.0Q253 541 318 541Q381 541 430.5 518.0Q480 495 511.5 453.5Q543 412 551 354H499Q490 414 443.0 453.5Q396 493 318 493Q249 493 203.0 462.0Q157 431 134.5 379.0Q112 327 112 264Q112 203 135.0 150.0Q158 97 204.0 64.5Q250 32 318 32Q371 32 411.5 51.5Q452 71 477.0 103.5Q502 136 507 175H559Q552 117 519.0 74.5Q486 32 434.0 7.5Q382 -17 318 -17Z"),
  ];
}
