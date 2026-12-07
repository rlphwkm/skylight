// Canvas renderer — the art piece.
//
// Motion model: every fix is stamped with its local arrival time and pushed to a
// per-aircraft history. We render the world RENDER_DELAY_MS in the past and
// *interpolate* between the two surrounding real fixes (rather than extrapolating
// into the future). Interpolating between known points is buttery smooth and
// removes the once-per-second "snap" you get from naive dead-reckoning. The small
// added latency is irrelevant for an ambient ceiling piece.
//
// Sky projection (projectionMode = "sky"): each fix is converted from ground
// position + altitude to azimuth/elevation on a look-up hemisphere (zenith =
// center, horizon = edge). Interpolation happens in ground space, then the
// trig mapping runs every frame so apparent angular speed matches lying outside
// and watching the real sky — fast overhead, slow at the horizon.
//
// Visual language: pure black, luminous altitude-graded glyphs, comet trails that
// taper and fade, and restrained typography that fades in only for the nearest few.

import {
  llToMeters,
  project,
  pxPerMeter,
  convertDistance,
  deadReckon,
  rangeMeters,
  metersToMiles,
  formatSpeed,
  formatAltitude,
  formatDistance,
  horizonRadiusM,
  groundToSkyAngles,
  projectAircraft,
  projectSkyPoint,
  skyGlyphScale,
  lerpAzimuth,
  DEG,
  EMERGENCY_SQUAWKS,
  bearing,
  greatCircleMiles,
  routePlausible,
  FT_TO_M,
  KM_TO_M,
  MI_TO_M,
  type Aircraft,
  type Config,
  type GroundSample,
  type Meters,
  type Point,
  type SkyAngles,
} from "@shared/index.js";
import { classifyGlyph, drawAircraftGlyph, GLYPH_SCALE } from "./aircraftGlyph.js";
import { computeSky, type Sky, type Tle, type SkyBody } from "./celestial.js";
import { visibleAsterisms } from "./stars.js";
import tzLookup from "tz-lookup";

/** How far in the past we render, ms. Just over the ~1 Hz fix interval. */
const RENDER_DELAY_MS = 1150;

/** Characteristic tints for the naked-eye planets, as "r,g,b". */
const PLANET_COLORS: Record<string, string> = {
  Venus: "255,244,214",
  Jupiter: "245,226,184",
  Mars: "232,131,90",
  Saturn: "232,217,160",
  Mercury: "200,192,176",
};

/** Screen radius for a planet glyph from its magnitude. */
function planetDrawSize(mag: number): number {
  return Math.max(1.6, Math.min(4, 3 - mag * 0.5));
}

/** Screen radius for a star glyph from its magnitude. */
function starDrawSize(mag: number): number {
  return Math.max(0.6, 2.6 - mag * 0.7);
}

/** Gap between sky-object edge and label anchor, px. */
const SKY_LABEL_GAP = 4;

// On-demand airport code -> city name cache (mirrors PlaneCard's /api/city lookup).
const cityCache = new Map<string, string>();
const cityInflight = new Set<string>();

function lookupCity(code?: string | null): string | undefined {
  if (!code) return undefined;
  const key = code.trim().toUpperCase();
  if (!key) return undefined;
  if (cityCache.has(key)) return cityCache.get(key);
  if (!cityInflight.has(key)) {
    cityInflight.add(key);
    fetch(`/api/city?code=${encodeURIComponent(key)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        cityCache.set(key, data?.city ?? key);
      })
      .catch(() => {
        cityCache.set(key, key);
      })
      .finally(() => {
        cityInflight.delete(key);
      });
  }
  return undefined;
}

function formatEndpoint(code?: string | null, prefilledCity?: string | null): string | null {
  if (!code) return null;
  const cleanCode = code.trim().toUpperCase();
  const city = (prefilledCity?.trim() || lookupCity(cleanCode))?.trim();
  if (city && city.toUpperCase() !== cleanCode) {
    return `${city} (${cleanCode})`;
  }
  return cleanCode;
}

interface SkyLabelEntry {
  p: Point;
  name: string;
  color: string;
  size: number;
  alpha: number;
  /** Lower = brighter / more important; gets the preferred slot first. */
  priority: number;
}

interface Sample {
  t: number; // performance.now() at arrival
  m: Meters;
  altFt: number;
  track?: number;
  gs?: number;
}

interface Track {
  ac: Aircraft;
  history: Sample[];
  firstSeen: number;
  lastSeen: number;
  hasPos: boolean;
  /** Smoothed appearance alpha (fade in on spawn, out when stale). */
  life: number;
  /** Eased on-screen glyph heading (rad), so track updates rotate smoothly. */
  headingSmooth?: number;
}

type ProjOpts = Parameters<typeof project>[1];

// Altitude colour ramp — warm low, cool high. Tuned to glow on black.
// High-sensitivity Flightradar24-style altitude colour ramp (ground -> cruise)
const ALT_STOPS: [number, [number, number, number]][] = [
  [0,     [255, 255, 255]],
  [10,    [255, 255, 251]],
  [20,    [255, 254, 247]],
  [30,    [255, 254, 243]],
  [40,    [255, 253, 239]],
  [50,    [255, 253, 236]],
  [60,    [255, 252, 232]],
  [70,    [255, 252, 228]],
  [80,    [255, 252, 224]],
  [90,    [255, 251, 220]],
  [100,   [255, 251, 216]],
  [110,   [255, 251, 212]],
  [120,   [255, 250, 208]],
  [130,   [255, 250, 204]],
  [140,   [255, 249, 200]],
  [150,   [255, 249, 197]],
  [160,   [255, 249, 193]],
  [170,   [255, 248, 189]],
  [180,   [255, 248, 185]],
  [190,   [255, 247, 181]],
  [200,   [255, 247, 177]],
  [210,   [255, 247, 173]],
  [220,   [255, 246, 169]],
  [230,   [255, 246, 165]],
  [240,   [255, 245, 161]],
  [250,   [255, 245, 157]],
  [260,   [255, 245, 153]],
  [270,   [255, 244, 149]],
  [280,   [255, 244, 145]],
  [290,   [255, 243, 141]],
  [300,   [255, 243, 137]],
  [310,   [255, 243, 133]],
  [320,   [255, 242, 129]],
  [330,   [255, 242, 125]],
  [340,   [255, 241, 121]],
  [350,   [255, 241, 118]],
  [360,   [255, 241, 114]],
  [370,   [255, 240, 110]],
  [380,   [255, 240, 106]],
  [390,   [255, 239, 102]],
  [400,   [255, 239, 98]],
  [410,   [255, 239, 94]],
  [420,   [255, 238, 90]],
  [430,   [255, 238, 86]],
  [440,   [255, 237, 82]],
  [450,   [255, 237, 79]],
  [460,   [255, 237, 75]],
  [470,   [255, 236, 71]],
  [480,   [255, 236, 67]],
  [490,   [255, 235, 63]],
  [500,   [255, 235, 59]],
  [510,   [255, 234, 59]],
  [520,   [255, 234, 59]],
  [530,   [255, 233, 59]],
  [540,   [255, 232, 59]],
  [550,   [255, 232, 58]],
  [560,   [255, 231, 58]],
  [570,   [255, 230, 58]],
  [580,   [255, 230, 58]],
  [590,   [255, 229, 58]],
  [600,   [255, 228, 57]],
  [610,   [255, 228, 57]],
  [620,   [255, 227, 57]],
  [630,   [255, 226, 57]],
  [640,   [255, 225, 57]],
  [650,   [255, 225, 56]],
  [660,   [255, 224, 56]],
  [670,   [255, 223, 56]],
  [680,   [255, 223, 56]],
  [690,   [255, 222, 56]],
  [700,   [255, 221, 55]],
  [710,   [255, 221, 55]],
  [720,   [255, 220, 55]],
  [730,   [255, 219, 55]],
  [740,   [255, 219, 55]],
  [750,   [255, 218, 54]],
  [760,   [255, 217, 54]],
  [770,   [255, 217, 54]],
  [780,   [255, 216, 54]],
  [790,   [255, 215, 54]],
  [800,   [255, 215, 53]],
  [810,   [255, 214, 53]],
  [820,   [255, 213, 53]],
  [830,   [255, 213, 53]],
  [840,   [255, 212, 53]],
  [850,   [255, 211, 52]],
  [860,   [255, 211, 52]],
  [870,   [255, 210, 52]],
  [880,   [255, 209, 52]],
  [890,   [255, 209, 52]],
  [900,   [255, 208, 51]],
  [910,   [255, 207, 51]],
  [920,   [255, 207, 51]],
  [930,   [255, 206, 51]],
  [940,   [255, 205, 51]],
  [950,   [255, 204, 50]],
  [960,   [255, 204, 50]],
  [970,   [255, 203, 50]],
  [980,   [255, 202, 50]],
  [990,   [255, 202, 50]],
  [1000,  [255, 201, 49]],
  [1010,  [255, 200, 49]],
  [1020,  [255, 200, 49]],
  [1030,  [255, 199, 49]],
  [1040,  [255, 198, 50]],
  [1050,  [255, 198, 50]],
  [1060,  [255, 197, 50]],
  [1070,  [255, 196, 50]],
  [1080,  [255, 196, 50]],
  [1090,  [255, 195, 50]],
  [1100,  [255, 194, 51]],
  [1110,  [255, 194, 51]],
  [1120,  [255, 193, 51]],
  [1130,  [255, 192, 51]],
  [1140,  [255, 192, 51]],
  [1150,  [255, 191, 51]],
  [1160,  [255, 190, 52]],
  [1170,  [255, 189, 52]],
  [1180,  [255, 189, 52]],
  [1190,  [255, 188, 52]],
  [1200,  [255, 187, 52]],
  [1210,  [255, 187, 52]],
  [1220,  [255, 186, 53]],
  [1230,  [255, 185, 53]],
  [1240,  [255, 185, 53]],
  [1250,  [255, 184, 53]],
  [1260,  [255, 183, 53]],
  [1270,  [255, 183, 53]],
  [1280,  [255, 182, 54]],
  [1290,  [255, 181, 54]],
  [1300,  [255, 181, 54]],
  [1310,  [255, 180, 54]],
  [1320,  [255, 179, 54]],
  [1330,  [255, 179, 54]],
  [1340,  [255, 178, 55]],
  [1350,  [255, 177, 55]],
  [1360,  [255, 177, 55]],
  [1370,  [255, 176, 55]],
  [1380,  [255, 175, 55]],
  [1390,  [255, 175, 55]],
  [1400,  [255, 174, 56]],
  [1410,  [255, 173, 56]],
  [1420,  [255, 173, 56]],
  [1430,  [255, 172, 56]],
  [1440,  [255, 171, 56]],
  [1450,  [255, 171, 56]],
  [1460,  [255, 170, 57]],
  [1470,  [255, 169, 57]],
  [1480,  [255, 168, 57]],
  [1490,  [255, 168, 57]],
  [1500,  [255, 167, 57]],
  [1510,  [255, 166, 57]],
  [1520,  [255, 166, 58]],
  [1530,  [255, 165, 58]],
  [1540,  [255, 164, 58]],
  [1550,  [255, 164, 58]],
  [1560,  [255, 163, 58]],
  [1570,  [255, 162, 58]],
  [1580,  [255, 162, 59]],
  [1590,  [255, 161, 59]],
  [1600,  [255, 160, 59]],
  [1610,  [255, 160, 59]],
  [1620,  [255, 159, 59]],
  [1630,  [255, 158, 59]],
  [1640,  [255, 158, 60]],
  [1650,  [255, 157, 60]],
  [1660,  [255, 156, 60]],
  [1670,  [255, 156, 60]],
  [1680,  [255, 155, 60]],
  [1690,  [255, 154, 60]],
  [1700,  [255, 154, 61]],
  [1710,  [255, 153, 61]],
  [1720,  [255, 152, 61]],
  [1730,  [255, 152, 61]],
  [1740,  [255, 151, 61]],
  [1750,  [255, 150, 61]],
  [1760,  [255, 150, 62]],
  [1770,  [255, 149, 62]],
  [1780,  [255, 148, 62]],
  [1790,  [255, 147, 62]],
  [1800,  [255, 147, 62]],
  [1810,  [255, 146, 62]],
  [1820,  [255, 145, 63]],
  [1830,  [255, 145, 63]],
  [1840,  [255, 144, 63]],
  [1850,  [255, 143, 63]],
  [1860,  [255, 143, 63]],
  [1870,  [255, 142, 63]],
  [1880,  [255, 141, 64]],
  [1890,  [255, 141, 64]],
  [1900,  [255, 140, 64]],
  [1910,  [255, 139, 64]],
  [1920,  [255, 139, 64]],
  [1930,  [255, 138, 64]],
  [1940,  [255, 137, 65]],
  [1950,  [255, 137, 65]],
  [1960,  [255, 136, 65]],
  [1970,  [255, 135, 65]],
  [1980,  [255, 135, 65]],
  [1990,  [255, 134, 65]],
  [2000,  [255, 133, 68]],
  [2050,  [255, 130, 71]],
  [2100,  [255, 126, 74]],
  [2150,  [255, 123, 77]],
  [2200,  [255, 119, 80]],
  [2250,  [255, 116, 83]],
  [2300,  [255, 112, 86]],
  [2350,  [255, 109, 89]],
  [2400,  [255, 105, 92]],
  [2450,  [255, 102, 95]],
  [2500,  [255, 98, 99]],
  [2550,  [255, 95, 102]],
  [2600,  [255, 92, 105]],
  [2650,  [255, 88, 108]],
  [2700,  [255, 85, 111]],
  [2750,  [255, 81, 114]],
  [2800,  [255, 78, 117]],
  [2850,  [255, 74, 120]],
  [2900,  [255, 71, 123]],
  [2950,  [255, 67, 126]],
  [3000,  [255, 64, 129]],
  [3050,  [254, 62, 132]],
  [3100,  [253, 61, 135]],
  [3150,  [252, 59, 138]],
  [3200,  [251, 58, 141]],
  [3250,  [250, 56, 144]],
  [3300,  [249, 54, 147]],
  [3350,  [248, 53, 150]],
  [3400,  [247, 51, 153]],
  [3450,  [246, 49, 156]],
  [3500,  [244, 48, 159]],
  [3550,  [243, 46, 162]],
  [3600,  [242, 45, 165]],
  [3650,  [241, 43, 168]],
  [3700,  [240, 41, 171]],
  [3750,  [239, 40, 174]],
  [3800,  [238, 38, 177]],
  [3850,  [237, 37, 180]],
  [3900,  [236, 35, 183]],
  [3950,  [235, 34, 186]],
  [4000,  [234, 32, 189]],
  [4050,  [233, 30, 192]],
  [4100,  [232, 29, 195]],
  [4150,  [231, 27, 198]],
  [4200,  [230, 26, 201]],
  [4250,  [229, 24, 204]],
  [4300,  [228, 22, 207]],
  [4350,  [227, 21, 210]],
  [4400,  [226, 19, 213]],
  [4450,  [225, 18, 216]],
  [4500,  [223, 16, 219]],
  [4550,  [222, 14, 222]],
  [4600,  [221, 13, 225]],
  [4650,  [220, 11, 228]],
  [4700,  [219, 10, 231]],
  [4750,  [218, 8, 234]],
  [4800,  [217, 6, 237]],
  [4850,  [216, 5, 240]],
  [4900,  [215, 3, 243]],
  [4950,  [214, 2, 246]],
  [5000,  [213, 0, 249]],
  [5100,  [209, 1, 249]],
  [5200,  [206, 2, 249]],
  [5300,  [202, 3, 250]],
  [5400,  [198, 4, 250]],
  [5500,  [194, 5, 250]],
  [5600,  [191, 6, 250]],
  [5700,  [187, 7, 251]],
  [5800,  [183, 8, 251]],
  [5900,  [180, 9, 251]],
  [6000,  [176, 10, 251]],
  [6100,  [172, 11, 251]],
  [6200,  [168, 12, 252]],
  [6300,  [165, 13, 252]],
  [6400,  [161, 14, 252]],
  [6500,  [157, 16, 252]],
  [6600,  [153, 17, 252]],
  [6700,  [150, 18, 253]],
  [6800,  [146, 19, 253]],
  [6900,  [142, 20, 253]],
  [7000,  [138, 21, 253]],
  [7100,  [135, 22, 253]],
  [7200,  [131, 23, 254]],
  [7300,  [127, 24, 254]],
  [7400,  [123, 25, 254]],
  [7500,  [120, 26, 254]],
  [7600,  [116, 27, 254]],
  [7700,  [112, 28, 255]],
  [7800,  [108, 29, 255]],
  [7900,  [105, 30, 255]],
  [8000,  [101, 31, 255]],
  [8100,  [100, 33, 255]],
  [8200,  [98, 36, 255]],
  [8300,  [97, 38, 255]],
  [8400,  [95, 40, 255]],
  [8500,  [94, 42, 255]],
  [8600,  [92, 45, 255]],
  [8700,  [91, 47, 255]],
  [8800,  [89, 49, 255]],
  [8900,  [88, 52, 255]],
  [9000,  [86, 54, 255]],
  [9100,  [85, 56, 255]],
  [9200,  [83, 58, 255]],
  [9300,  [82, 61, 255]],
  [9400,  [80, 63, 255]],
  [9500,  [79, 65, 255]],
  [9600,  [77, 67, 255]],
  [9700,  [76, 70, 255]],
  [9800,  [74, 72, 255]],
  [9900,  [73, 74, 255]],
  [10000, [71, 76, 255]],
  [10100, [70, 78, 255]],
  [10200, [68, 81, 255]],
  [10300, [67, 83, 255]],
  [10400, [65, 85, 255]],
  [10500, [64, 88, 255]],
  [10600, [62, 90, 255]],
  [10700, [61, 92, 255]],
  [10800, [59, 94, 255]],
  [10900, [58, 97, 255]],
  [11000, [56, 99, 255]],
  [11100, [55, 101, 255]],
  [11200, [53, 103, 255]],
  [11300, [52, 106, 255]],
  [11400, [50, 108, 255]],
  [11500, [49, 110, 255]],
  [11600, [47, 112, 255]],
  [11700, [46, 114, 255]],
  [11800, [44, 117, 255]],
  [11900, [43, 119, 255]],
  [12000, [41, 121, 255]],
  [12100, [41, 122, 255]],
  [12200, [40, 124, 255]],
  [12300, [40, 125, 255]],
  [12400, [39, 127, 255]],
  [12500, [39, 128, 255]],
  [12600, [38, 129, 255]],
  [12700, [38, 131, 255]],
  [12800, [37, 132, 255]],
  [12900, [37, 134, 255]],
  [13000, [36, 135, 255]],
  [13100, [36, 136, 255]],
  [13200, [35, 138, 255]],
  [13300, [35, 139, 255]],
  [13400, [34, 140, 255]],
  [13500, [34, 141, 255]],
  [13600, [33, 143, 255]],
  [13700, [33, 144, 255]],
  [13800, [32, 145, 255]],
  [13900, [32, 147, 255]],
  [14000, [31, 148, 255]],
  [14100, [31, 149, 255]],
  [14200, [30, 151, 255]],
  [14300, [30, 152, 255]],
  [14400, [29, 154, 255]],
  [14500, [29, 155, 255]],
  [14600, [28, 156, 255]],
  [14700, [28, 158, 255]],
  [14800, [27, 159, 255]],
  [14900, [27, 161, 255]],
  [15000, [26, 162, 255]],
  [15100, [26, 163, 255]],
  [15200, [25, 165, 255]],
  [15300, [25, 166, 255]],
  [15400, [24, 167, 255]],
  [15500, [24, 168, 255]],
  [15600, [23, 170, 255]],
  [15700, [23, 171, 255]],
  [15800, [22, 172, 255]],
  [15900, [22, 174, 255]],
  [16000, [21, 175, 255]],
  [16100, [20, 176, 255]],
  [16200, [20, 178, 255]],
  [16300, [19, 179, 255]],
  [16400, [19, 181, 255]],
  [16500, [18, 182, 255]],
  [16600, [18, 183, 255]],
  [16700, [17, 185, 255]],
  [16800, [17, 186, 255]],
  [16900, [16, 188, 255]],
  [17000, [15, 189, 255]],
  [17100, [15, 190, 255]],
  [17200, [14, 192, 255]],
  [17300, [14, 193, 255]],
  [17400, [13, 194, 255]],
  [17500, [13, 195, 255]],
  [17600, [12, 197, 255]],
  [17700, [12, 198, 255]],
  [17800, [11, 199, 255]],
  [17900, [11, 201, 255]],
  [18000, [10, 202, 255]],
  [18100, [10, 203, 255]],
  [18200, [9, 205, 255]],
  [18300, [9, 206, 255]],
  [18400, [8, 208, 255]],
  [18500, [8, 209, 255]],
  [18600, [7, 210, 255]],
  [18700, [7, 212, 255]],
  [18800, [6, 213, 255]],
  [18900, [6, 215, 255]],
  [19000, [5, 216, 255]],
  [19100, [5, 217, 255]],
  [19200, [4, 219, 255]],
  [19300, [4, 220, 255]],
  [19400, [3, 221, 255]],
  [19500, [3, 222, 255]],
  [19600, [2, 224, 255]],
  [19700, [2, 225, 255]],
  [19800, [1, 226, 255]],
  [19900, [1, 228, 255]],
  [20000, [0, 229, 255]],
  [20100, [0, 229, 254]],
  [20200, [0, 229, 252]],
  [20300, [0, 229, 251]],
  [20400, [0, 229, 249]],
  [20500, [0, 229, 248]],
  [20600, [0, 229, 247]],
  [20700, [0, 229, 245]],
  [20800, [0, 229, 244]],
  [20900, [0, 229, 242]],
  [21000, [0, 229, 241]],
  [21100, [0, 229, 240]],
  [21200, [0, 229, 238]],
  [21300, [0, 229, 237]],
  [21400, [0, 229, 235]],
  [21500, [0, 229, 234]],
  [21600, [0, 229, 232]],
  [21700, [0, 229, 231]],
  [21800, [0, 229, 230]],
  [21900, [0, 229, 228]],
  [22000, [0, 229, 228]],
  [22100, [0, 229, 227]],
  [22200, [0, 229, 225]],
  [22300, [0, 229, 224]],
  [22400, [0, 229, 222]],
  [22500, [0, 229, 221]],
  [22600, [0, 229, 220]],
  [22700, [0, 229, 218]],
  [22800, [0, 229, 217]],
  [22900, [0, 229, 215]],
  [23000, [0, 229, 214]],
  [23100, [0, 229, 213]],
  [23200, [0, 229, 211]],
  [23300, [0, 229, 210]],
  [23400, [0, 229, 208]],
  [23500, [0, 229, 207]],
  [23600, [0, 229, 206]],
  [23700, [0, 229, 204]],
  [23800, [0, 229, 203]],
  [23900, [0, 229, 201]],
  [24000, [0, 229, 200]],
  [24100, [0, 229, 199]],
  [24200, [0, 229, 197]],
  [24300, [0, 229, 196]],
  [24400, [0, 229, 195]],
  [24500, [0, 230, 194]],
  [24600, [0, 230, 192]],
  [24700, [0, 230, 191]],
  [24800, [0, 230, 190]],
  [24900, [0, 230, 188]],
  [25000, [0, 230, 187]],
  [25100, [0, 230, 186]],
  [25200, [0, 230, 184]],
  [25300, [0, 230, 183]],
  [25400, [0, 230, 181]],
  [25500, [0, 230, 180]],
  [25600, [0, 230, 179]],
  [25700, [0, 230, 177]],
  [25800, [0, 230, 176]],
  [25900, [0, 230, 174]],
  [26000, [0, 230, 173]],
  [26100, [0, 230, 172]],
  [26200, [0, 230, 170]],
  [26300, [0, 230, 169]],
  [26400, [0, 230, 167]],
  [26500, [0, 230, 166]],
  [26600, [0, 230, 165]],
  [26700, [0, 230, 163]],
  [26800, [0, 230, 162]],
  [26900, [0, 230, 160]],
  [27000, [0, 230, 159]],
  [27100, [0, 230, 158]],
  [27200, [0, 230, 156]],
  [27300, [0, 230, 155]],
  [27400, [0, 230, 153]],
  [27500, [0, 230, 152]],
  [27600, [0, 230, 151]],
  [27700, [0, 230, 149]],
  [27800, [0, 230, 148]],
  [27900, [0, 230, 146]],
  [28000, [0, 230, 145]],
  [28100, [0, 230, 144]],
  [28200, [0, 230, 142]],
  [28300, [0, 230, 141]],
  [28400, [0, 230, 140]],
  [28500, [0, 230, 139]],
  [28600, [0, 230, 137]],
  [28700, [0, 230, 136]],
  [28800, [0, 230, 135]],
  [28900, [0, 230, 133]],
  [29000, [0, 230, 132]],
  [29100, [0, 230, 131]],
  [29200, [0, 230, 129]],
  [29300, [0, 230, 128]],
  [29400, [0, 230, 126]],
  [29500, [0, 230, 125]],
  [29600, [0, 230, 124]],
  [29700, [0, 230, 122]],
  [29800, [0, 230, 121]],
  [29900, [0, 230, 119]],
  [30000, [0, 230, 118]],
  [30100, [2, 230, 117]],
  [30200, [4, 231, 116]],
  [30300, [6, 231, 114]],
  [30400, [8, 231, 113]],
  [30500, [10, 231, 112]],
  [30600, [12, 232, 111]],
  [30700, [14, 232, 110]],
  [30800, [16, 232, 108]],
  [30900, [18, 233, 107]],
  [31000, [20, 233, 106]],
  [31100, [22, 233, 105]],
  [31200, [24, 233, 104]],
  [31300, [26, 234, 102]],
  [31400, [28, 234, 101]],
  [31500, [30, 234, 100]],
  [31600, [32, 234, 99]],
  [31700, [34, 235, 98]],
  [31800, [36, 235, 96]],
  [31900, [38, 235, 95]],
  [32000, [40, 235, 94]],
  [32100, [42, 235, 93]],
  [32200, [44, 236, 92]],
  [32300, [46, 236, 90]],
  [32400, [48, 236, 89]],
  [32500, [50, 237, 88]],
  [32600, [51, 237, 87]],
  [32700, [53, 237, 86]],
  [32800, [55, 237, 84]],
  [32900, [57, 238, 83]],
  [33000, [59, 238, 83]],
  [33100, [61, 238, 82]],
  [33200, [63, 238, 81]],
  [33300, [65, 239, 79]],
  [33400, [67, 239, 78]],
  [33500, [69, 239, 77]],
  [33600, [71, 239, 76]],
  [33700, [73, 240, 75]],
  [33800, [75, 240, 73]],
  [33900, [77, 240, 72]],
  [34000, [79, 240, 71]],
  [34100, [81, 240, 70]],
  [34200, [83, 241, 69]],
  [34300, [85, 241, 67]],
  [34400, [87, 241, 66]],
  [34500, [89, 242, 65]],
  [34600, [91, 242, 64]],
  [34700, [93, 242, 63]],
  [34800, [95, 242, 61]],
  [34900, [97, 243, 60]],
  [35000, [99, 243, 59]],
  [35100, [101, 243, 58]],
  [35200, [103, 243, 57]],
  [35300, [105, 244, 55]],
  [35400, [107, 244, 54]],
  [35500, [109, 244, 53]],
  [35600, [111, 244, 52]],
  [35700, [113, 245, 51]],
  [35800, [115, 245, 49]],
  [35900, [117, 245, 48]],
  [36000, [119, 245, 47]],
  [36100, [121, 245, 46]],
  [36200, [123, 246, 45]],
  [36300, [125, 246, 43]],
  [36400, [127, 246, 42]],
  [36500, [129, 247, 41]],
  [36600, [131, 247, 40]],
  [36700, [133, 247, 39]],
  [36800, [135, 247, 37]],
  [36900, [137, 248, 36]],
  [37000, [139, 248, 35]],
  [37100, [141, 248, 34]],
  [37200, [143, 248, 33]],
  [37300, [145, 249, 31]],
  [37400, [147, 249, 30]],
  [37500, [148, 249, 29]],
  [37600, [150, 249, 28]],
  [37700, [152, 250, 27]],
  [37800, [154, 250, 25]],
  [37900, [156, 250, 24]],
  [38000, [158, 250, 24]],
  [38100, [160, 250, 23]],
  [38200, [162, 251, 22]],
  [38300, [164, 251, 20]],
  [38400, [166, 251, 19]],
  [38500, [168, 252, 18]],
  [38600, [170, 252, 17]],
  [38700, [172, 252, 16]],
  [38800, [174, 252, 14]],
  [38900, [176, 253, 13]],
  [39000, [178, 253, 12]],
  [39100, [180, 253, 11]],
  [39200, [182, 253, 10]],
  [39300, [184, 254, 8]],
  [39400, [186, 254, 7]],
  [39500, [188, 254, 6]],
  [39600, [190, 254, 5]],
  [39700, [192, 255, 4]],
  [39800, [194, 255, 2]],
  [39900, [196, 255, 1]],
  [40000, [198, 255, 0]],
  [40100, [198, 255, 0]],
  [40200, [198, 255, 0]],
  [40300, [198, 255, 0]],
  [40400, [198, 255, 0]],
  [40500, [198, 255, 0]],
  [40600, [198, 255, 0]],
  [40700, [198, 255, 0]],
  [40800, [198, 255, 0]],
  [40900, [198, 255, 0]],
  [41000, [198, 255, 0]],
  [41100, [198, 255, 0]],
  [41200, [198, 255, 0]],
  [41300, [198, 255, 0]],
  [41400, [198, 255, 0]],
  [41500, [198, 255, 0]],
  [41600, [198, 255, 0]],
  [41700, [198, 255, 0]],
  [41800, [198, 255, 0]],
  [41900, [198, 255, 0]],
  [42000, [198, 255, 0]],
  [42100, [198, 255, 0]],
  [42200, [198, 255, 0]],
  [42300, [198, 255, 0]],
  [42400, [198, 255, 0]],
  [42500, [198, 255, 0]],
  [42600, [198, 255, 0]],
  [42700, [198, 255, 0]],
  [42800, [198, 255, 0]],
  [42900, [198, 255, 0]],
  [43000, [198, 255, 0]],
  [43100, [198, 255, 0]],
  [43200, [198, 255, 0]],
  [43300, [198, 255, 0]],
  [43400, [198, 255, 0]],
  [43500, [198, 255, 0]],
  [43600, [198, 255, 0]],
  [43700, [198, 255, 0]],
  [43800, [198, 255, 0]],
  [43900, [198, 255, 0]],
  [44000, [198, 255, 0]],
  [44100, [198, 255, 0]],
  [44200, [198, 255, 0]],
  [44300, [198, 255, 0]],
  [44400, [198, 255, 0]],
  [44500, [198, 255, 0]],
  [44600, [198, 255, 0]],
  [44700, [198, 255, 0]],
  [44800, [198, 255, 0]],
  [44900, [198, 255, 0]],
  [45000, [198, 255, 0]],
  [45100, [198, 255, 0]],
  [45200, [198, 255, 0]],
  [45300, [198, 255, 0]],
  [45400, [198, 255, 0]],
  [45500, [198, 255, 0]],
  [45600, [198, 255, 0]],
  [45700, [198, 255, 0]],
  [45800, [198, 255, 0]],
  [45900, [198, 255, 0]],
  [46000, [198, 255, 0]],
  [46100, [198, 255, 0]],
  [46200, [198, 255, 0]],
  [46300, [198, 255, 0]],
  [46400, [198, 255, 0]],
  [46500, [198, 255, 0]],
  [46600, [198, 255, 0]],
  [46700, [198, 255, 0]],
  [46800, [198, 255, 0]],
  [46900, [198, 255, 0]],
  [47000, [198, 255, 0]],
  [47100, [198, 255, 0]],
  [47200, [198, 255, 0]],
  [47300, [198, 255, 0]],
  [47400, [198, 255, 0]],
  [47500, [198, 255, 0]],
  [47600, [198, 255, 0]],
  [47700, [198, 255, 0]],
  [47800, [198, 255, 0]],
  [47900, [198, 255, 0]],
  [48000, [198, 255, 0]],
  [48100, [198, 255, 0]],
  [48200, [198, 255, 0]],
  [48300, [198, 255, 0]],
  [48400, [198, 255, 0]],
  [48500, [198, 255, 0]],
  [48600, [198, 255, 0]],
  [48700, [198, 255, 0]],
  [48800, [198, 255, 0]],
  [48900, [198, 255, 0]],
  [49000, [198, 255, 0]],
  [49100, [198, 255, 0]],
  [49200, [198, 255, 0]],
  [49300, [198, 255, 0]],
  [49400, [198, 255, 0]],
  [49500, [198, 255, 0]],
  [49600, [198, 255, 0]],
  [49700, [198, 255, 0]],
  [49800, [198, 255, 0]],
  [49900, [198, 255, 0]],
  [50000, [198, 255, 0]],
];

function altRamp(alt: number): [number, number, number] {
  if (alt <= ALT_STOPS[0][0]) return ALT_STOPS[0][1];
  for (let i = 1; i < ALT_STOPS.length; i++) {
    if (alt <= ALT_STOPS[i][0]) {
      const [a0, c0] = ALT_STOPS[i - 1];
      const [a1, c1] = ALT_STOPS[i];
      const f = (alt - a0) / (a1 - a0);
      return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
      ];
    }
  }
  return ALT_STOPS[ALT_STOPS.length - 1][1];
}

export function labelLines(cfg: Config, ac: Aircraft): { text: string; kind: "title" | "sub" }[] {
  const f = cfg.showFields;
  const out: { text: string; kind: "title" | "sub" }[] = [];

  // 1. Title: "BA001 · British Airways"
  if (f.name) {
    const flight = ac.flight?.trim();
    const airline = ac.airline?.trim();
    const titleParts = cfg.nameDisplay === "flight"
      ? [flight]
      : [flight, airline].filter(Boolean);
    
    const title = titleParts.length ? titleParts.join(" · ") : ac.hex.toUpperCase();
    out.push({ text: title, kind: "title" });
  }

  // 2. Telemetry: "60,000 ft   1,173 kt   -1536 fpm"
  const telemetry: string[] = [];
  const alt = ac.altBaro ?? ac.altGeom;
  if (f.altitude) {
    if (ac.onGround) telemetry.push("GND");
    else if (alt != null) telemetry.push(formatAltitude(alt, cfg.altitudeUnit));
  }
  if (f.speed && ac.gs != null) {
    telemetry.push(formatSpeed(ac.gs, cfg.speedUnit));
  }
  if (f.verticalRate && ac.baroRate != null) {
    const sign = ac.baroRate > 0 ? "+" : "";
    telemetry.push(`${sign}${ac.baroRate} fpm`);
  }
  if (telemetry.length) {
    out.push({ text: telemetry.join("   "), kind: "sub" });
  }

  // 3. Aircraft & Tail: "Concorde · G-BOAA"
  const airframe: string[] = [];
  if (f.type && (ac.typeName || ac.typeCode)) {
    airframe.push(ac.typeName ?? ac.typeCode!);
  }
  if (f.registration && ac.registration) {
    airframe.push(ac.registration);
  }
  if (airframe.length) {
    out.push({ text: airframe.join(" · "), kind: "sub" });
  }

  // 4 & 5. Route & Distances:
  // "New York (JFK) → London (LHR)"
  // "06:24 local · 67 mi (JFK) · 93 mi (LHR)"
  if (f.destination && ac.destination && routePlausible(ac, cfg)) {
    const origin = formatEndpoint(ac.origin, ac.originCity);
    const destination = formatEndpoint(ac.destination, ac.destinationCity);
    out.push({ text: [origin, destination].filter(Boolean).join(" → "), kind: "sub" });

    if (cfg.showRouteDetail && ac.destLat != null && ac.destLon != null) {
      const bits: string[] = [`${localTimeAt(ac.destLat, ac.destLon)} local`];

      if (ac.lat != null && ac.lon != null) {
        // Distance from origin (requires originLat / originLon on Aircraft)
        if (ac.originLat != null && ac.originLon != null && ac.origin) {
          const origMi = Math.round(greatCircleMiles(ac.lat, ac.lon, ac.originLat, ac.originLon));
          if (origMi > 1) {
            bits.push(`${formatDistance(origMi, cfg.distanceUnit)} (${ac.origin.trim().toUpperCase()})`);
          }
        }

        // Distance to destination
        const destMi = Math.round(greatCircleMiles(ac.lat, ac.lon, ac.destLat, ac.destLon));
        if (destMi > 1) {
          bits.push(`${formatDistance(destMi, cfg.distanceUnit)} (${ac.destination.trim().toUpperCase()})`);
        }
      }

      out.push({ text: bits.join(" · "), kind: "sub" });
    }
  }

  return out;
}

  if (f.registration && ac.registration) out.push({ text: ac.registration, kind: "sub" });
  // Req 4: Show flight number after tail number (avoid duplicating if title already equals ac.flight)
  if (f.flightNumber && ac.flight && title !== ac.flight) {
    out.push({ text: ac.flight, kind: "sub" });
  }

  return out;
}

const rgba = (c: [number, number, number], a: number) =>
  `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

interface Visible {
  tr: Track;
  sample: GroundSample;
  sky: SkyAngles | null;
  p: Point;
  heading: number;
  rangeMi: number;
  alpha: number;
  color: [number, number, number];
  emergency: boolean;
  sizeScale: number;
}

export interface Pickable {
  id: string;
  kind: "aircraft" | "satellite";
  x: number;
  y: number;
  ac?: Aircraft;
  sat?: SkyBody;
}

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private tracks = new Map<string, Track>();
  private raf = 0;
  private tleTimer: ReturnType<typeof setInterval> | null = null;
  private dpr = 1;
  private w = 0;
  private h = 0;
  private prevFrame = 0;
  /** When the next frame is due (ms, rAF clock), for the maxFps cap.
   *  0 = uninitialized; set on the first capped frame. */
  private nextFrameDue = 0;
  /** Current frame time in seconds, for animating props/rotors. */
  private frameT = 0;

  // Sky layer state.
  private tles: Tle[] = [];
  private sky: Sky = { stars: [], sats: [], planets: [] };
  private skyComputedAt = 0;
  private skyOffsetUsed = NaN;

  /** When the source went down (rAF clock), null while healthy. While down,
   *  the staleness clock pauses so a transient fetch failure doesn't wipe the
   *  sky and re-spawn everything seconds later (#24). */
  private sourceDownAt: number | null = null;

  private lastPickables: Pickable[] = [];
  private satPickables: Pickable[] = [];
  private lastAlpha = new Map<string, number>();
  private hoveredId: string | null = null;
  private lastFrameDt = 0.016;
  private selectedId: string | null = null;
  private hoverScale = new Map<string, number>();

  constructor(
    private canvas: HTMLCanvasElement,
    private getConfig: () => Config,
  ) {
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas context unavailable");
    this.ctx = ctx;
    this.resize();
  }

  start(): void {
    void this.fetchTles();
    this.tleTimer = setInterval(() => void this.fetchTles(), 3600_000);
    const loop = (now: number) => {
      this.raf = requestAnimationFrame(loop);
      // Cap to maxFps via an accumulator: advance a running "due" time by whole
      // frame intervals so the cadence stays anchored to a schedule (even
      // pacing, no drift) rather than to actual draw timestamps. fps <= 0 means
      // uncapped — draw on every rAF tick.
      const fps = this.getConfig().maxFps;
      if (fps > 0) {
        const interval = 1000 / fps;
        if (this.nextFrameDue === 0) this.nextFrameDue = now;
        if (now < this.nextFrameDue) return; // not due yet — skip this tick
        this.nextFrameDue += interval;
        // If we've fallen more than a frame behind (e.g. tab was backgrounded
        // or a draw stalled), resync to avoid a burst of catch-up frames.
        if (now - this.nextFrameDue > interval) this.nextFrameDue = now + interval;
      } else {
        this.nextFrameDue = 0; // reset so re-enabling the cap starts clean
      }
      this.draw();
    };
    this.raf = requestAnimationFrame(loop);
  }

  setHovered(id: string | null): void {
    this.hoveredId = id;
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
  }

  getPickables(): Pickable[] {
    return [...this.lastPickables, ...this.satPickables];
  }

  getScreenPos(id: string): { x: number; y: number } | null {
    const p =
      this.lastPickables.find((p) => p.id === id) ??
      this.satPickables.find((p) => p.id === id);
    return p ? { x: p.x, y: p.y } : null;
  }

  getPickable(id: string): Pickable | null {
    return (
      this.lastPickables.find((p) => p.id === id) ??
      this.satPickables.find((p) => p.id === id) ??
      null
    );
  }

  /** Current on-screen render alpha (0..1) for a tracked aircraft — the same
   *  value driving the glyph's actual visible fade (edge-of-radius fade +
   *  spawn/stale fade combined), or 0 if it's not currently being drawn at
   *  all. Lets card UI mirror the glyph's true fade instead of a value that
   *  can stay pinned at 1 while the glyph has already faded to invisible. */
  getAlpha(hex: string): number {
    return this.lastAlpha.get(hex) ?? 0;
  }

  /** Smoothly eases a glyph's size multiplier toward 1.45× when active
   *  (hovered/selected), back to 1× otherwise. Self-prunes so the map never
   *  grows unbounded across the thousands of satellites that pass through. */
  private easedScale(id: string, active: boolean): number {
    const target = active ? 1.45 : 1;
    const cur = this.hoverScale.get(id) ?? 1;
    const next = cur + (target - cur) * Math.min(1, this.lastFrameDt * 8);
    if (!active && Math.abs(next - 1) < 0.01) {
      this.hoverScale.delete(id);
      return 1;
    }
    this.hoverScale.set(id, next);
    return next;
  }

  private async fetchTles(): Promise<void> {
    try {
      const res = await fetch("/api/tle");
      if (res.ok) this.tles = (await res.json()) as Tle[];
    } catch {
      /* keep whatever we had */
    }
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    if (this.tleTimer !== null) {
      clearInterval(this.tleTimer);
      this.tleTimer = null;
    }
  }

  resize(): void {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = this.canvas.clientWidth;
    this.h = this.canvas.clientHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  /** Source health from server status messages. */
  setSourceOk(ok: boolean): void {
    if (ok) this.sourceDownAt = null;
    else this.sourceDownAt ??= performance.now();
  }

  /** Feed a fresh snapshot. Stamps each fix with local arrival time. */
  update(aircraft: Aircraft[]): void {
    const cfg = this.getConfig();
    const now = performance.now();
    for (const ac of aircraft) {
      if (!this.passesFilter(ac, cfg)) continue;
      const hasPos = ac.lat != null && ac.lon != null;
      const m = hasPos
        ? llToMeters(ac.lat!, ac.lon!, cfg.centerLat, cfg.centerLon)
        : { east: 0, north: 0 };
      const altFt = ac.altBaro ?? ac.altGeom ?? 0;
      let tr = this.tracks.get(ac.hex);
      if (!tr) {
        tr = { ac, history: [], firstSeen: now, lastSeen: now, hasPos, life: 0 };
        this.tracks.set(ac.hex, tr);
      }
      tr.ac = ac;
      tr.lastSeen = now;
      tr.hasPos = hasPos;
      if (hasPos) {
        const last = tr.history[tr.history.length - 1];
        // Dedup identical fixes (source sometimes repeats a position).
        if (
          !last ||
          last.m.east !== m.east ||
          last.m.north !== m.north ||
          last.altFt !== altFt
        ) {
          tr.history.push({ t: now, m, altFt, track: ac.track, gs: ac.gs });
        }
      }
    }
  }

  private passesFilter(ac: Aircraft, cfg: Config): boolean {
    if (cfg.hideOnGround && ac.onGround) return false;
    const alt = ac.altBaro ?? ac.altGeom;
    if (alt != null) {
      if (alt < cfg.minAltitudeFt) return false;
      if (alt > cfg.maxAltitudeFt) return false;
    }
    return true;
  }

  /** Interpolate a track's ground fix (+ altitude) at render time `tt`. */
  private sampleAt(tr: Track, tt: number, cfg: Config): GroundSample | null {
    const h = tr.history;
    if (h.length === 0) return null;
    if (tt <= h[0].t) return { m: h[0].m, altFt: h[0].altFt };
    const lastS = h[h.length - 1];
    if (tt >= lastS.t) {
      const dt = Math.min((tt - lastS.t) / 1000, cfg.maxExtrapolationSec);
      const m = cfg.interpolate
        ? deadReckon(lastS.m, lastS.track, lastS.gs, dt)
        : lastS.m;
      const vr = tr.ac.baroRate ?? 0;
      const altFt = lastS.altFt + (vr / 60) * dt;
      return { m, altFt };
    }
    for (let i = h.length - 1; i > 0; i--) {
      if (h[i - 1].t <= tt && tt <= h[i].t) {
        const a = h[i - 1];
        const b = h[i];
        const f = (tt - a.t) / Math.max(1, b.t - a.t);
        return {
          m: {
            east: a.m.east + (b.m.east - a.m.east) * f,
            north: a.m.north + (b.m.north - a.m.north) * f,
          },
          altFt: a.altFt + (b.altFt - a.altFt) * f,
        };
      }
    }
    return { m: lastS.m, altFt: lastS.altFt };
  }

  private horizonM(cfg: Config): number {
    return horizonRadiusM(cfg.radiusMiles);
  }

  /** Azimuth fallback when an aircraft is directly overhead (zenith singularity). */
  private fallbackAz(tr: Track): number | undefined {
    return tr.ac.track ?? tr.history[tr.history.length - 1]?.track;
  }

  private toPoint(
    sample: GroundSample,
    cfg: Config,
    proj: ProjOpts,
    tr?: Track,
  ): Point {
    return projectAircraft(
      sample,
      cfg.projectionMode,
      proj,
      this.horizonM(cfg),
      tr ? this.fallbackAz(tr) : undefined,
    );
  }

  private draw(): void {
    const cfg = this.getConfig();
    const ctx = this.ctx;
    const now = performance.now();
    const frameDt = this.prevFrame ? (now - this.prevFrame) / 1000 : 0.016;
    this.prevFrame = now;
    this.lastFrameDt = frameDt;
    this.frameT = now / 1000;

    if (this.canvas.clientWidth !== this.w || this.canvas.clientHeight !== this.h) {
      this.resize();
    }

    ctx.fillStyle = cfg.palette.bg;
    ctx.fillRect(0, 0, this.w, this.h);

    const pxPerM = pxPerMeter(this.w, this.h, cfg.radiusMiles);
    const proj: ProjOpts = {
      rotationDeg: cfg.rotationDeg,
      mirrorX: cfg.mirrorX,
      mirrorY: cfg.mirrorY,
      pxPerM,
      screenW: this.w,
      screenH: this.h,
    };

    this.satPickables = [];
    this.updateSky(cfg, now);
    this.drawSky(cfg, proj);
    this.drawOverlays(cfg, proj);
    if (cfg.showAirport) this.drawAirport(cfg, proj);

    const tt = now - RENDER_DELAY_MS;
    const visible: Visible[] = [];

    for (const [hex, tr] of this.tracks) {
      let stale = (now - tr.lastSeen) / 1000;
      if (this.sourceDownAt !== null) {
        // Outage: hold staleness at its value when the source went down, so
        // planes dim in place instead of vanishing. A hard cap still clears
        // the sky if the source stays dead — frozen planes stop being true.
        const downFor = (now - this.sourceDownAt) / 1000;
        stale = Math.max(0, stale - downFor);
        if ((now - tr.lastSeen) / 1000 > Math.max(cfg.staleSec, 90)) {
          this.tracks.delete(hex);
          continue;
        }
      }
      if (stale > cfg.staleSec) {
        this.tracks.delete(hex);
        continue;
      }
      // Trim history to the trail window (+ a little headroom for interp).
      const keep = Math.max(cfg.trailSeconds, 6) * 1000 + 4000;
      while (tr.history.length > 2 && now - tr.history[0].t > keep) tr.history.shift();

      // Fade in on spawn, fade out as it goes stale.
      const target = stale > cfg.staleSec * 0.5 ? 0 : 1;
      tr.life += (target - tr.life) * Math.min(1, frameDt * 3.5);

      if (!tr.hasPos) continue;
      const sample = this.sampleAt(tr, tt, cfg);
      if (!sample) continue;

      const rangeMi = metersToMiles(rangeMeters(sample.m));
      if (rangeMi > cfg.radiusMiles * 1.08) continue;

      const sky =
        cfg.projectionMode === "sky"
          ? groundToSkyAngles(sample.m, sample.altFt, this.fallbackAz(tr))
          : null;
      const p = this.toPoint(sample, cfg, proj, tr);
      // Ease the glyph toward its target heading (shortest arc) so once-a-fix
      // track changes read as a turn, not a snap (#61).
      const headingRaw = this.screenHeading(tr, tt, cfg, proj);
      const prevHeading = tr.headingSmooth ?? headingRaw;
      const arc = ((headingRaw - prevHeading + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      const heading = prevHeading + arc * Math.min(1, frameDt * 6);
      tr.headingSmooth = heading;
      const edgeFade =
        cfg.projectionMode === "sky" && sky
          ? clamp01(sky.elev / 6) * clamp01((cfg.radiusMiles - rangeMi) / (cfg.radiusMiles * 0.14))
          : clamp01((cfg.radiusMiles - rangeMi) / (cfg.radiusMiles * 0.14));
      const alpha = clamp01(edgeFade) * tr.life * cfg.brightness;
      const alt = sample.altFt;
      const color = cfg.altitudeColor ? altRamp(alt) : hexToRgb(cfg.palette.glyph);
      const emergency = cfg.highlightEmergency && !!tr.ac.squawk && EMERGENCY_SQUAWKS.has(tr.ac.squawk);
      const sizeScale =
        cfg.projectionMode === "sky" && sky ? skyGlyphScale(sky.slantM) : 1;

      visible.push({ tr, sample, sky, p, heading, rangeMi, alpha, color, emergency, sizeScale });
    }

    // Nearest last so it paints on top.
    visible.sort((a, b) => b.rangeMi - a.rangeMi);

    this.lastAlpha.clear();
    for (const v of visible) this.lastAlpha.set(v.tr.ac.hex, v.alpha);

    this.lastPickables = visible.map((v) => ({
      id: v.tr.ac.hex,
      kind: "aircraft" as const,
      x: v.p.x,
      y: v.p.y,
      ac: v.tr.ac,
    }));

    // Trails + glyphs for everyone.
    if (cfg.showDestArc) for (const v of visible) this.drawDestArc(cfg, proj, v);
    for (const v of visible) this.drawTrail(cfg, proj, v, tt);
    for (const v of visible) this.drawGlyph(cfg, v);

    // Labels: nearest are at the END after the sort.
    const byNear = [...visible].reverse(); // nearest first
    this.drawLabels(cfg, byNear);

    if (cfg.theme === "focus" && byNear.length) this.drawDetailPanel(cfg, byNear[0]);
  }

  /**
   * Run `draw` with the canvas rotated by `labelRotationDeg` around an anchor,
   * so text reads upright from where the viewer lies without moving the field.
   */
  private withLabelRotation(cfg: Config, ax: number, ay: number, draw: () => void): void {
    if (!cfg.labelRotationDeg) {
      draw();
      return;
    }
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate((cfg.labelRotationDeg * Math.PI) / 180);
    ctx.translate(-ax, -ay);
    draw();
    ctx.restore();
  }

  private screenHeading(tr: Track, tt: number, cfg: Config, proj: ProjOpts): number {
    // Reported ground track first: it's transponder-smoothed and stays stable
    // even when the aircraft barely moves on screen. Slow GA traffic at a wide
    // radius covers well under a pixel in this ±400 ms window, so a heading
    // derived from screen positions is atan2 of fix noise — the glyph spins
    // like a radar sweep (#61). Projecting a dead-reckoned point through the
    // same transform keeps rotation/mirror/sky-dome handling intact.
    const mid = this.sampleAt(tr, tt, cfg);
    const track = this.fallbackAz(tr);
    if (mid && track != null) {
      const ahead = deadReckon(mid.m, track, 120, 1);
      const p0 = this.toPoint(mid, cfg, proj, tr);
      const p1 = this.toPoint({ m: ahead, altFt: mid.altFt }, cfg, proj, tr);
      return Math.atan2(p1.y - p0.y, p1.x - p0.x);
    }
    // No reported track anywhere in history: fall back to screen motion, but
    // only over a baseline long enough that position jitter can't dominate.
    const a = this.sampleAt(tr, tt - 400, cfg);
    const b = this.sampleAt(tr, tt + 400, cfg);
    if (a && b) {
      const pa = this.toPoint(a, cfg, proj, tr);
      const pb = this.toPoint(b, cfg, proj, tr);
      if (Math.hypot(pb.x - pa.x, pb.y - pa.y) > 2) {
        return Math.atan2(pb.y - pa.y, pb.x - pa.x);
      }
    }
    return 0;
  }

  // --- overlays: whisper-quiet rings + compass ---
  private drawOverlays(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    const cx = this.w / 2;
    const cy = this.h / 2;
    const hM = this.horizonM(cfg);
    const skyMode = cfg.projectionMode === "sky";

    if (cfg.rangeRings) {
      ctx.save();
      if (skyMode) {
        // Elevation contours on the look-up dome (15° … 75° above horizon).
        for (const elev of [15, 30, 45, 60, 75]) {
          const r = (1 - elev / 90) * hM * proj.pxPerM;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = rgba(hexToRgb(cfg.palette.grid), (0.22 + elev / 300) * cfg.brightness);
          ctx.lineWidth = 1;
          ctx.setLineDash(elev === 45 ? [] : [2, 8]);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.font = `300 9px ${cfg.fonts.mono}`;
        ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.22 * cfg.brightness);
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (const elev of [30, 60]) {
          const r = (1 - elev / 90) * hM * proj.pxPerM;
          ctx.fillText(`${elev}°`, cx + r + 4, cy);
        }
      } else {
        for (let step = 1; step <= Math.floor(convertDistance(cfg.radiusMiles, cfg.distanceUnit)); step++) {
          const r = step * (cfg.distanceUnit === "mi" ? MI_TO_M : KM_TO_M) * proj.pxPerM;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = rgba(hexToRgb(cfg.palette.grid), 0.5 * cfg.brightness);
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 7]);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
      // Zenith mark.
      ctx.beginPath();
      ctx.arc(cx, cy, 2, 0, Math.PI * 2);
      ctx.fillStyle = rgba(hexToRgb(cfg.palette.grid), 0.7 * cfg.brightness);
      ctx.fill();
      ctx.restore();
    }

    if (cfg.compass) {
      ctx.save();
      ctx.font = `300 12px ${cfg.fonts.label}`;
      ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.32 * cfg.brightness);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      try {
        ctx.letterSpacing = "3px";
      } catch {
        /* older browsers */
      }
      for (const [label, deg] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]] as [string, number][]) {
        const p = skyMode
          ? projectSkyPoint(deg, 1.5, proj, hM)
          : project(
              {
                east: Math.sin((deg * Math.PI) / 180) * 1e6,
                north: Math.cos((deg * Math.PI) / 180) * 1e6,
              },
              { ...proj, pxPerM: (Math.min(this.w, this.h) / 2) * 0.965 / 1e6 },
            );
        this.withLabelRotation(cfg, p.x, p.y, () => ctx.fillText(label, p.x, p.y));
      }
      try {
        ctx.letterSpacing = "0px";
      } catch {
        /* noop */
      }
      ctx.restore();
    }
  }

  // --- airports: runways at true geographic position, one group per airport ---
// --- airports: runways at true geographic position, one group per airport ---
  private drawAirport(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    const rwyRgb: [number, number, number] = [150, 180, 220];
    const airports = cfg.airports?.length ? cfg.airports : cfg.airport ? [cfg.airport] : [];

    for (const ap of airports) {
      let cx = 0;
      let cy = 0;
      let n = 0;

      for (const r of ap.runways ?? []) {
        const a = this.toScreen(r.le, cfg, proj);
        const b = this.toScreen(r.he, cfg, proj);
        // True runway width in px, nudged up a touch so it stays legible.
        const wpx = Math.max(2.5, r.widthFt * FT_TO_M * proj.pxPerM * 1.4);

        ctx.save();
        ctx.lineCap = "butt";
        // Asphalt body.
        ctx.strokeStyle = rgba(rwyRgb, 0.16 * cfg.brightness);
        ctx.lineWidth = wpx;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        // Dashed centerline.
        ctx.strokeStyle = rgba([210, 226, 255], 0.22 * cfg.brightness);
        ctx.lineWidth = 1;
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();

        cx += (a.x + b.x) / 2;
        cy += (a.y + b.y) / 2;
        n++;
      }

      // Airport label at the runway centroid.
      if (n && ap.name) {
        cx /= n;
        cy /= n;
        ctx.save();
        ctx.font = `300 13px ${cfg.fonts.label}`;
        ctx.fillStyle = rgba(rwyRgb, 0.5 * cfg.brightness);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        try {
          ctx.letterSpacing = "4px";
        } catch {
          /* noop */
        }
        ctx.fillText(ap.name, cx, cy);
        try {
          ctx.letterSpacing = "0px";
        } catch {
          /* noop */
        }
        ctx.restore();
      }
    }
  }

  private toScreen(ll: [number, number], cfg: Config, proj: ProjOpts, altFt = 0): Point {
    const sample: GroundSample = {
      m: llToMeters(ll[0], ll[1], cfg.centerLat, cfg.centerLon),
      altFt,
    };
    return this.toPoint(sample, cfg, proj);
  }

  // --- sky layer (sun / moon / stars / satellites) ---
  private updateSky(cfg: Config, now: number): void {
    const want =
      cfg.showStars || cfg.showSun || cfg.showMoon || cfg.showSatellites || cfg.showPlanets;
    if (!want) {
      this.sky = { stars: [], sats: [], planets: [] };
      return;
    }
    if (now - this.skyComputedAt < 5000 && this.skyOffsetUsed === cfg.skyTimeOffsetMin) return;
    this.skyComputedAt = now;
    this.skyOffsetUsed = cfg.skyTimeOffsetMin;
    const date = new Date(Date.now() + cfg.skyTimeOffsetMin * 60000);
    this.sky = computeSky(date, cfg.centerLat, cfg.centerLon, {
      sun: cfg.showSun,
      moon: cfg.showMoon,
      stars: cfg.showStars,
      satellites: cfg.showSatellites,
      planets: cfg.showPlanets,
      magLimit: cfg.starMagLimit,
      tles: this.tles,
    });
  }

  /** Place an (azimuth, altitude) sky point on the field. Zenith=center, horizon=edge. */
  private projectSky(az: number, alt: number, cfg: Config, proj: ProjOpts): Point {
    return projectSkyPoint(az, alt, proj, this.horizonM(cfg));
  }

  private drawSky(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    const b = cfg.brightness;
    const skyLabels: SkyLabelEntry[] = [];

    // Asterism lines (faint) — need star screen points by id.
    if (cfg.showStars && this.sky.stars.length) {
      const pts = new Map<string, Point>();
      for (const s of this.sky.stars) {
        if (s.id) pts.set(s.id, this.projectSky(s.az, s.alt, cfg, proj));
      }
      ctx.save();
      ctx.strokeStyle = `rgba(150,170,220,${0.14 * b})`;
      ctx.lineWidth = 1;
      for (const [a, c] of visibleAsterisms(cfg.constellations)) {
        const pa = pts.get(a);
        const pc = pts.get(c);
        if (pa && pc) {
          ctx.beginPath();
          ctx.moveTo(pa.x, pa.y);
          ctx.lineTo(pc.x, pc.y);
          ctx.stroke();
        }
      }
      ctx.restore();

      // Stars themselves, sized + twinkling by magnitude.
      for (const s of this.sky.stars) {
        // Project directly so stars without an id still draw.
        const p = this.projectSky(s.az, s.alt, cfg, proj);
        const mag = s.mag ?? 2;
        const size = starDrawSize(mag);
        const tw = 0.78 + 0.22 * Math.sin(this.frameT * 3 + s.az);
        const a = clamp01((2.8 - mag) / 3) * b * tw;
        ctx.beginPath();
        ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(214,224,255,${a})`;
        if (mag < 0.6) {
          ctx.shadowColor = `rgba(200,215,255,${a})`;
          ctx.shadowBlur = size * 3;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
        if (mag < cfg.starLabelMagLimit && s.name) {
          skyLabels.push({
            p,
            name: s.name,
            color: "#AEB6C6",
            size,
            alpha: 0.5 * b,
            priority: mag,
          });
        }
      }
    }

    if (cfg.showMoon && this.sky.moon && this.sky.moon.alt > -2) {
      this.drawMoon(this.projectSky(this.sky.moon.az, this.sky.moon.alt, cfg, proj),
        this.sky.moon.illum ?? 1, this.sky.moon.waning ?? false, b);
    }
    if (cfg.showSun && this.sky.sun && this.sky.sun.alt > -2) {
      this.drawSun(this.projectSky(this.sky.sun.az, this.sky.sun.alt, cfg, proj), b);
    }
    if (cfg.showPlanets && this.sky.planets.length) {
      for (const pl of this.sky.planets) {
        const p = this.projectSky(pl.az, pl.alt, cfg, proj);
        const mag = pl.mag ?? 1;
        // Brighter planets (lower magnitude) read larger, with a soft glow.
        const size = planetDrawSize(mag);
        const col = PLANET_COLORS[pl.name ?? ""] ?? "230,224,205";
        ctx.beginPath();
        ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${col},${0.95 * b})`;
        if (mag < 0.5) {
          ctx.shadowColor = `rgba(${col},${b})`;
          ctx.shadowBlur = size * 2.5;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
        if (pl.name) {
          skyLabels.push({
            p,
            name: pl.name,
            color: `rgb(${col})`,
            size,
            alpha: 0.7 * b,
            priority: mag,
          });
        }
      }
    }

    if (cfg.showSatellites && this.sky.sats.length) {
      this.sky.sats.forEach((sat, i) => {
        const p = this.projectSky(sat.az, sat.alt, cfg, proj);
        const iss = sat.kind === "iss";
        // Index fallback keeps the ID stable across frames (coordinates don't).
        const satId = sat.noradId ?? sat.name ?? `sat-${i}`;
        const isActive = satId === this.hoveredId || satId === this.selectedId;

        this.satPickables.push({ id: satId, kind: "satellite", x: p.x, y: p.y, sat });

        const baseSize = iss ? 3 : 1.6;
        const hoverMul = this.easedScale(satId, isActive);
        const size = baseSize * hoverMul;
        const dotColor = isActive ? "255,255,255" : iss ? "140,255,214" : "170,205,255";

        ctx.beginPath();
        ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${dotColor},${(iss || isActive ? 0.95 : 0.65) * b})`;
        if (iss || isActive) {
          ctx.shadowColor = `rgba(${dotColor},${b})`;
          ctx.shadowBlur = isActive ? 12 : 10;
        }
        ctx.fill();
        ctx.shadowBlur = 0;

        const labelColor = isActive ? "#FFFFFF" : iss ? "#8CFFD6" : "#AEB6C6";
        if (iss) {
          skyLabels.push({
            p,
            name: "ISS",
            color: labelColor,
            size,
            alpha: 0.9 * b,
            priority: -1,
          });
        } else if (cfg.satelliteLabels && sat.name) {
          skyLabels.push({
            p,
            name: sat.name,
            color: labelColor,
            size,
            alpha: 0.6 * b,
            priority: 5,
          });
        }
      });
    }

    if (skyLabels.length) this.placeSkyLabels(skyLabels, cfg);
  }

  private drawSun(p: Point, b: number): void {
    const ctx = this.ctx;
    ctx.save();
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 26);
    g.addColorStop(0, `rgba(255,210,120,${0.9 * b})`);
    g.addColorStop(0.4, `rgba(255,180,80,${0.4 * b})`);
    g.addColorStop(1, "rgba(255,170,70,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = `rgba(255,224,150,${b})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawMoon(p: Point, illum: number, waning: boolean, b: number): void {
    const ctx = this.ctx;
    const r = 8;
    ctx.save();
    // Soft glow.
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 2.6);
    g.addColorStop(0, `rgba(220,228,245,${0.35 * b})`);
    g.addColorStop(1, "rgba(220,228,245,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r * 2.6, 0, Math.PI * 2);
    ctx.fill();
    // Dim full disc (earthshine).
    ctx.fillStyle = `rgba(64,72,90,${0.55 * b})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    // Lit region: bright limb semicircle + elliptical terminator.
    ctx.translate(p.x, p.y);
    ctx.scale(waning ? -1 : 1, 1); // bright limb on the right (waxing) / left (waning)
    const rx = r * (1 - 2 * illum); // >0 crescent, <0 gibbous, 0 = half
    ctx.beginPath();
    ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
    ctx.ellipse(0, 0, Math.abs(rx), r, 0, Math.PI / 2, -Math.PI / 2, rx > 0);
    ctx.closePath();
    ctx.fillStyle = `rgba(232,238,250,${b})`;
    ctx.fill();
    ctx.restore();
  }

  private skyLabel(
    p: Point,
    text: string,
    cfg: Config,
    alpha: number,
    color = "#AEB6C6",
    align: CanvasTextAlign = "left",
  ): void {
    const ctx = this.ctx;
    this.withLabelRotation(cfg, p.x, p.y, () => {
      ctx.save();
      ctx.font = `300 10px ${cfg.fonts.label}`;
      ctx.fillStyle = color;
      ctx.globalAlpha = alpha;
      ctx.textAlign = align;
      ctx.textBaseline = "middle";
      try {
        ctx.letterSpacing = "1px";
      } catch {
        /* noop */
      }
      const tx = align === "right" ? p.x - 5 : align === "center" ? p.x : p.x + 5;
      ctx.fillText(text, tx, p.y);
      try {
        ctx.letterSpacing = "0px";
      } catch {
        /* noop */
      }
      ctx.restore();
    });
  }

  private measureSkyLabel(text: string, cfg: Config): { w: number; h: number } {
    const ctx = this.ctx;
    ctx.font = `300 10px ${cfg.fonts.label}`;
    try {
      ctx.letterSpacing = "1px";
    } catch {
      /* noop */
    }
    const w = ctx.measureText(text).width;
    try {
      ctx.letterSpacing = "0px";
    } catch {
      /* noop */
    }
    return { w: w + 2, h: 12 };
  }

  private skyLabelBox(
    anchor: Point,
    w: number,
    h: number,
    align: CanvasTextAlign,
  ): { x: number; y: number; w: number; h: number } {
    let x: number;
    if (align === "right") x = anchor.x - 5 - w;
    else if (align === "center") x = anchor.x - w / 2;
    else x = anchor.x + 5;
    return { x, y: anchor.y - h / 2, w, h };
  }

  /** Candidate label positions at a fixed gap from the object edge. */
  private skyLabelSlots(
    p: Point,
    size: number,
    h: number,
  ): { anchor: Point; align: CanvasTextAlign }[] {
    const g = SKY_LABEL_GAP;
    const r = size + g;
    const d = r * Math.SQRT1_2;
    const v = r + h / 2;
    const far = r + h + g;
    const farD = far * Math.SQRT1_2;

    return [
      { anchor: { x: p.x + d, y: p.y - d }, align: "left" },
      { anchor: { x: p.x + d, y: p.y + d }, align: "left" },
      { anchor: { x: p.x - d, y: p.y - d }, align: "right" },
      { anchor: { x: p.x - d, y: p.y + d }, align: "right" },
      { anchor: { x: p.x, y: p.y - v }, align: "center" },
      { anchor: { x: p.x, y: p.y + v }, align: "center" },
      { anchor: { x: p.x + farD, y: p.y - farD }, align: "left" },
      { anchor: { x: p.x - farD, y: p.y - farD }, align: "right" },
    ];
  }

  /** Place sky-object labels so they never overlap each other. */
  private placeSkyLabels(entries: SkyLabelEntry[], cfg: Config): void {
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    const onScreen = (b: { x: number; y: number; w: number; h: number }) =>
      b.x >= 6 && b.x + b.w <= this.w - 6 && b.y >= 6 && b.y + b.h <= this.h - 6;

    const sorted = [...entries].sort((a, b) => a.priority - b.priority);

    for (const entry of sorted) {
      const { w, h } = this.measureSkyLabel(entry.name, cfg);
      type Slot = { anchor: Point; align: CanvasTextAlign };
      const slots: Slot[] = this.skyLabelSlots(entry.p, entry.size, h);

      let chosen: Slot | null = null;
      for (const slot of slots) {
        const box = this.skyLabelBox(slot.anchor, w, h, slot.align);
        if (onScreen(box) && !this.collides(box, placed)) {
          chosen = slot;
          placed.push(box);
          break;
        }
      }
      if (!chosen) {
        let slot = slots[0];
        let box = this.skyLabelBox(slot.anchor, w, h, slot.align);
        for (let k = 0; k < 10 && (this.collides(box, placed) || !onScreen(box)); k++) {
          slot = {
            anchor: { x: slot.anchor.x, y: slot.anchor.y - (h + SKY_LABEL_GAP) },
            align: slot.align,
          };
          box = this.skyLabelBox(slot.anchor, w, h, slot.align);
        }
        chosen = slot;
        placed.push(box);
      }
      this.skyLabel(chosen.anchor, entry.name, cfg, entry.alpha, entry.color, chosen.align);
    }
  }

  // --- window to elsewhere: faint arc toward destination ---
  private drawDestArc(cfg: Config, proj: ProjOpts, v: Visible): void {
    const ac = v.tr.ac;
    if (ac.lat == null || ac.lon == null || ac.destLat == null || ac.destLon == null) return;
    if (!routePlausible(ac, cfg)) return;

    const ctx = this.ctx;
    const destAz = bearing(ac.lat, ac.lon, ac.destLat, ac.destLon);
    const pts: Point[] = [v.p];

    if (cfg.projectionMode === "sky" && v.sky) {
      // Curve along the dome from the aircraft's sky position toward the
      // destination azimuth at the horizon — a realistic look-up great-circle hint.
      const steps = 10;
      for (let i = 1; i <= steps; i++) {
        const f = i / steps;
        const az = lerpAzimuth(v.sky.az, destAz, f);
        const elev = v.sky.elev * (1 - f * f);
        pts.push(this.projectSky(az, elev, cfg, proj));
      }
    } else {
      const brg = destAz * DEG;
      const stepM = this.horizonM(cfg) * 0.5;
      const ahead = project(
        {
          east: v.sample.m.east + Math.sin(brg) * stepM,
          north: v.sample.m.north + Math.cos(brg) * stepM,
        },
        proj,
      );
      const dx = ahead.x - v.p.x;
      const dy = ahead.y - v.p.y;
      const len = Math.hypot(dx, dy) || 1;
      const L = Math.min(this.w, this.h) * 0.24;
      pts.push({ x: v.p.x + (dx / len) * L, y: v.p.y + (dy / len) * L });
    }

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 1; i < pts.length; i++) {
      const f = i / (pts.length - 1);
      ctx.strokeStyle = rgba(v.color, (0.34 - f * 0.28) * v.alpha);
      ctx.lineWidth = 1.4 - f * 0.5;
      ctx.setLineDash(f > 0.6 ? [2, 5] : []);
      ctx.beginPath();
      ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
      ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // --- comet trail ---
  private drawTrail(cfg: Config, proj: ProjOpts, v: Visible, tt: number): void {
    if (cfg.trailSeconds <= 0) return;
    const ctx = this.ctx;
    const h = v.tr.history;
    if (h.length < 2) return;

    // Build the polyline from real fixes within the window, ending at the head.
    const windowMs = cfg.trailSeconds * 1000;
    const pts: { p: Point; age: number; altFt: number }[] = [];
    for (const s of h) {
      if (s.t < tt - windowMs || s.t > tt) continue;
      const sample: GroundSample = { m: s.m, altFt: s.altFt };
      pts.push({
        p: this.toPoint(sample, cfg, proj, v.tr),
        age: (tt - s.t) / windowMs,
        altFt: s.altFt,
      });
    }
    pts.push({ p: v.p, age: 0, altFt: v.sample.altFt });
    if (pts.length < 2) return;

    const isSelected =
      v.tr.ac.hex === this.hoveredId || v.tr.ac.hex === this.selectedId;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const f = 1 - b.age; // 1 at head, 0 at tail
      const trailColor: [number, number, number] = isSelected
        ? [255, 255, 255]
        : cfg.altitudeColor
          ? altRamp((a.altFt + b.altFt) * 0.5)
          : v.color;
      ctx.strokeStyle = rgba(trailColor, 0.55 * f * v.alpha);
      ctx.lineWidth = 0.7 + 2.2 * f * (cfg.glyphSizePx / 14);
      ctx.beginPath();
      ctx.moveTo(a.p.x, a.p.y);
      ctx.lineTo(b.p.x, b.p.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // --- glyph: type-aware luminous silhouette ---
  private drawGlyph(cfg: Config, v: Visible): void {
    const ctx = this.ctx;
    const isActive = v.tr.ac.hex === this.hoveredId || v.tr.ac.hex === this.selectedId;
    const color = v.emergency
      ? hexToRgb(cfg.palette.warn)
      : isActive
        ? ([255, 255, 255] as [number, number, number])
        : v.color;
    const kind = classifyGlyph(v.tr.ac);
    const hoverMul = this.easedScale(v.tr.ac.hex, isActive);
    const s = cfg.glyphSizePx * GLYPH_SCALE[kind] * v.sizeScale * hoverMul;

    ctx.save();
    ctx.translate(v.p.x, v.p.y);
    ctx.rotate(v.heading + Math.PI / 2);

    // Soft halo — restrained so the silhouette reads as an aircraft.
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.7);
    halo.addColorStop(0, rgba(color, 0.16 * v.alpha));
    halo.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, s * 1.7, 0, Math.PI * 2);
    ctx.fill();

    drawAircraftGlyph(ctx, kind, s, color, v.alpha, this.frameT, hexSeed(v.tr.ac.hex));
    ctx.restore();
  }

  // --- labels: restrained typography, nearest only ---
  private placedBoxes: { x: number; y: number; w: number; h: number }[] = [];

  private drawLabels(cfg: Config, nearestFirst: Visible[]): void {
    const limit =
      cfg.labelDensity === "all"
        ? nearestFirst.length
        : cfg.labelDensity === "nearestN"
          ? cfg.nearestN
          : 1;
    this.placedBoxes = [];
    for (let i = 0; i < Math.min(limit, nearestFirst.length); i++) {
      // Nearest labels brightest; gently dim further ones (but keep readable).
      const prom = 1 - i / Math.max(1, nearestFirst.length);
      this.drawLabel(cfg, nearestFirst[i], 0.7 + 0.3 * prom);
    }
  }

  private measureLabel(
    cfg: Config,
    lines: { text: string; kind: "title" | "sub" }[],
  ): { w: number; lh: number; h: number } {
    const ctx = this.ctx;
    const lh = 16;
    let w = 0;
    for (const ln of lines) {
      ctx.font = ln.kind === "title" ? `500 14px ${cfg.fonts.label}` : `400 11px ${cfg.fonts.label}`;
      try {
        ctx.letterSpacing = ln.kind === "title" ? "1.5px" : "0.5px";
      } catch {
        /* noop */
      }
      w = Math.max(w, ctx.measureText(ln.text).width);
    }
    try {
      ctx.letterSpacing = "0px";
    } catch {
      /* noop */
    }
    return { w: w + 2, lh, h: lines.length * lh };
  }

  private collides(
    b: { x: number; y: number; w: number; h: number },
    boxes: { x: number; y: number; w: number; h: number }[] = this.placedBoxes,
  ): boolean {
    const pad = 3;
    for (const p of boxes) {
      if (
        b.x - pad < p.x + p.w &&
        b.x + b.w + pad > p.x &&
        b.y - pad < p.y + p.h &&
        b.y + b.h + pad > p.y
      ) {
        return true;
      }
    }
    return false;
  }

  private drawLabel(cfg: Config, v: Visible, strength: number): void {
    const ctx = this.ctx;
    const lines = labelLines(cfg, v.tr.ac);
    if (!lines.length) return;
    const a = v.alpha * strength;
    if (a < 0.04) return;

    const { w, lh, h } = this.measureLabel(cfg, lines);

    const gap = cfg.glyphSizePx * 0.7 + 9;
    const onScreen = (b: { x: number; y: number; w: number; h: number }) =>
      b.x >= 6 && b.x + b.w <= this.w - 6 && b.y >= 6 && b.y + b.h <= this.h - 6;

    // Try four quadrants, then nudge downward, to avoid overlapping other labels.
    const candidates = [
      { x: v.p.x + gap, y: v.p.y - gap - h },
      { x: v.p.x + gap, y: v.p.y + gap },
      { x: v.p.x - gap - w, y: v.p.y - gap - h },
      { x: v.p.x - gap - w, y: v.p.y + gap },
    ];
    let box: { x: number; y: number; w: number; h: number } | null = null;
    for (const c of candidates) {
      const b = { x: c.x, y: c.y, w, h };
      if (onScreen(b) && !this.collides(b)) {
        box = b;
        break;
      }
    }
    if (!box) {
      let b = { x: v.p.x + gap, y: v.p.y - gap - h, w, h };
      for (let k = 0; k < 9 && (this.collides(b) || !onScreen(b)); k++) {
        b = { ...b, y: b.y + lh + 2 };
      }
      box = b;
    }
    box.x = Math.max(6, Math.min(box.x, this.w - 6 - w));
    box.y = Math.max(6, Math.min(box.y, this.h - 6 - h));
    this.placedBoxes.push(box);

    // Hairline leader from glyph to the nearest edge of the label.
    const anchorX = box.x + w / 2 < v.p.x ? box.x + w : box.x;
    const anchorY = Math.max(box.y, Math.min(v.p.y, box.y + h));
    // Rotate the whole label (leader + text) around the glyph so it reads
    // upright from where you lie, without disturbing the field.
    this.withLabelRotation(cfg, v.p.x, v.p.y, () => {
      ctx.save();
      ctx.strokeStyle = rgba(hexToRgb(cfg.palette.text), 0.24 * a);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(v.p.x, v.p.y);
      ctx.lineTo(anchorX, anchorY);
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.shadowColor = "rgba(0,0,0,0.9)";
      ctx.shadowBlur = 6;
      ctx.strokeStyle = rgba(hexToRgb(cfg.palette.bg), a);
      ctx.lineWidth = 3;
      ctx.lineJoin = "round";

      let y = box.y;
      let lastLineKind;
      for (const ln of lines) {
        if (ln.kind === "title") {
          ctx.font = `500 14px ${cfg.fonts.label}`;
          ctx.fillStyle = rgba([245, 247, 255], a);
          try {
            ctx.letterSpacing = "1.5px";
          } catch {
            /* noop */
          }
        } else {
          ctx.font = `400 11px ${cfg.fonts.label}`;
          ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.82 * a);
          try {
            ctx.letterSpacing = "0.5px";
          } catch {
            /* noop */
          }
        }

        // after drawing the title we need a to draw further down for the following line (due to the larger font size of the title)
        y += lastLineKind === "title" ? lh + 2 : lh;

        ctx.strokeText(ln.text, box.x, y);
        ctx.fillText(ln.text, box.x, y);

        lastLineKind = ln.kind;
      }

      try {
        ctx.letterSpacing = "0px";
      } catch {
        /* noop */
      }
      ctx.restore();
    });
  }

  private drawDetailPanel(cfg: Config, v: Visible): void {
    const ac = v.tr.ac;
    const x = 40;
    const y = this.h - 120;
    this.withLabelRotation(cfg, x, y, () => this.drawDetailPanelText(cfg, v, ac, x, y));
  }

  private drawDetailPanelText(cfg: Config, v: Visible, ac: Aircraft, x: number, y: number): void {
    const ctx = this.ctx;
    ctx.save();

    ctx.shadowColor = "rgba(0,0,0,0.9)";
    ctx.shadowBlur = 10;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.strokeStyle = rgba(hexToRgb(cfg.palette.bg), v.alpha);
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    try {
      ctx.letterSpacing = "2px";
    } catch {
      /* noop */
    }

    const flightText = ac.flight ?? ac.hex.toUpperCase();
    ctx.font = `300 34px ${cfg.fonts.label}`;
    ctx.fillStyle = rgba([245, 247, 255], v.alpha);
    ctx.strokeText(flightText, x, y);
    ctx.fillText(flightText, x, y);
    try {
      ctx.letterSpacing = "0.5px";
    } catch {
      /* noop */
    }

    ctx.font = `400 15px ${cfg.fonts.label}`;
    ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.85 * v.alpha);
    const dpAlt = ac.altBaro ?? ac.altGeom;
    const routeText =
      ac.origin && ac.destination && routePlausible(ac, cfg)
        ? [formatEndpoint(ac.origin, ac.originCity), formatEndpoint(ac.destination, ac.destinationCity)]
            .filter(Boolean)
            .join(" → ")
        : null;
    const bits = [
      ac.airline,
      ac.typeName ?? ac.typeCode,
      ac.onGround ? "on ground" : dpAlt != null ? formatAltitude(dpAlt, cfg.altitudeUnit) : null,
      ac.gs != null ? formatSpeed(ac.gs, cfg.speedUnit) : null,
      routeText,
    ].filter(Boolean);

    const detailText = bits.join("    ·    ");
    ctx.strokeText(detailText, x, y + 26);
    ctx.fillText(detailText, x, y + 26);
    try {
      ctx.letterSpacing = "0px";
    } catch {
      /* noop */
    }

    ctx.restore();
  }
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Stable per-aircraft phase offset (0..2π) so props/rotors aren't all in sync.
 *  Uses a 32-bit hash so the offsets spread over the full circle, not just 360 steps. */
function hexSeed(hex: string): number {
  let n = 0;
  for (let i = 0; i < hex.length; i++) n = (Math.imul(n, 31) + hex.charCodeAt(i)) | 0;
  return ((n >>> 0) / 4294967296) * Math.PI * 2;
}

/** Civil local time at a place as HH:MM (real timezone incl. DST). Falls
 *  back to longitude-based mean solar time if the tz lookup fails — solar
 *  time can read ~an hour off the wall clock (#25). */
function localTimeAt(lat: number, lon: number): string {
  try {
    const tz = tzLookup(lat, lon);
    return new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: tz,
    });
  } catch {
    const now = new Date();
    const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    let m = (utcMin + (lon / 15) * 60) % 1440;
    if (m < 0) m += 1440;
    const hh = Math.floor(m / 60);
    const mm = Math.floor(m % 60);
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const m = hex.replace("#", "");
  const n = m.length === 3 ? m.split("").map((c) => c + c).join("") : m;
  const int = parseInt(n, 16);
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255];
}
