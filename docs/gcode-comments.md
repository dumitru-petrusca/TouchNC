# Tool and stock comments in G-code

TouchNC reads tool and stock data from G-code comments in this CAM-neutral format. Any post
processor can write it, so programs from different CAM systems look the same to TouchNC. The
reference post that writes it is [GRBL-Post](https://github.com/dumitru-petrusca/GRBL-Post) (CAMWorks /
SOLIDWORKS CAM).

All lengths are in the program's units (`G20` inches, `G21` mm); angles are in degrees. Keys are
case-insensitive, separated by spaces, in any order. Numbers may have a trailing decimal point
(`19.`).

## Stock

```
(STOCK L=<length> W=<width> H=<height> [SHAPE=BOX|CYLINDER|TUBE] [ID=<inner diameter>] [X=<x> Y=<y> Z=<z>])
```

Size of the stock, written once before the first move. `SHAPE=CYLINDER` is the cylinder inscribed in
the `L × W` box, `SHAPE=TUBE` the same with a bore of diameter `ID`. `X`, `Y`, `Z` (all three) are the
stock's lowest corner in work coordinates: TouchNC then draws the stock exactly there, with its top at
`Z + H`. Without them, `Z0` is the top of the stock and TouchNC places it around the cuts.

## Fixture

```
(FIXTURE VISE Z=<z> H=<height> [PRESET=KURT-4|KURT-6 | STYLE=KURT|PLAIN JH=<jh> BH=<bh> HD=<hd> BW=<bw> FW=<fw> FH=<fh>])
(FIXTURE CHUCK X=<x> Y=<y> D=<diameter> Z=<z> H=<height> [BH=<bh>] [JZ=<jz>] [STEPS=<n>])
(FIXTURE JAW X=<x> Y=<y> A=<angle> W=<width> T=<thickness>)
```

Optional: how the part is held, in work coordinates, written once right after `(STOCK ...)`: a `VISE`
or `CHUCK` line followed by one `JAW` line per jaw (2 for a vise, 3 or 4 for a chuck). TouchNC draws
it in the Program tab's 3D view as the CAM tab shows it; it is not checked against the toolpath.

| Key | Meaning |
|---|---|
| `Z` | Work Z the jaws stand on: the bottom of the stock, and the top of the chuck body. |
| `H` | Jaw (grip) height above `Z`. |
| `PRESET` | Kurt 4" or Kurt 6" vise (the default library vises), drawn with its jaw bodies, body and parallels. Missing (and no `STYLE`): two plain jaw blocks. |
| `STYLE` (`VISE`) | Another library vise: `KURT` (Kurt look) or `PLAIN` (plain boxes), with all of the body keys below. |
| `JH`, `BH` (`VISE`) | Jaw plate height, and the body height from the table to the jaw top. |
| `HD`, `BW` (`VISE`) | Depth of each jaw body behind its plate, and the body width. |
| `FW`, `FH` (`VISE`) | Base flange width and height. |
| `BH` (`CHUCK`) | Chuck body height. Missing: `max(15, 0.45 × D)`. |
| `JZ` (`CHUCK`) | Work Z of the chuck face when it is below `Z` (the chuck's jaws are taller than the grip). Missing: `Z`. |
| `STEPS` (`CHUCK`) | Jaw steps, `1` to `3`. Missing: `2`. |
| `X`, `Y` (`CHUCK`) | Chuck axis. |
| `D` (`CHUCK`) | Chuck body diameter. The body is drawn below the chuck face (`Z`, or `JZ`). |
| `X`, `Y` (`JAW`) | Middle of the jaw's gripping face (where it touches the part). |
| `A` (`JAW`) | Direction from the gripping face into the jaw, away from the part: degrees counterclockwise from `+X`. A Kurt vise is square to its first jaw. |
| `W` (`JAW`) | Jaw width along the gripping face. |
| `T` (`JAW`) | Jaw thickness (vise) or radial depth (chuck) in direction `A`. |

Only the last `VISE` or `CHUCK` line counts, with the `JAW` lines after it. TouchNC ignores a fixture
with a missing key, a size that is not positive, or the wrong number of jaws.

### Example

A `80 × 30 × 20` block, origin at the centre of its top, in a Kurt 4" vise gripping its `±Y` sides
`10` high:

```
(STOCK L=80.000 W=30.000 H=20.000 X=-40.000 Y=-15.000 Z=-20.000)
(FIXTURE VISE Z=-20.000 H=10.000 PRESET=KURT-4)
(FIXTURE JAW X=0.000 Y=-15.000 A=270.000 W=101.600 T=15.880)
(FIXTURE JAW X=0.000 Y=15.000 A=90.000 W=101.600 T=15.880)
```

## Material

```
(MATERIAL <name>)
```

Optional: the workpiece material, e.g. `(MATERIAL 6061 aluminium)` or `(MATERIAL 304 stainless)`. The
simulation uses it for the cutting load estimate: steel, stainless, brass and plastics are
recognised by name; anything else is taken as aluminium.

## Tool

```
(TOOL T<n> TYPE=<type> D=<diameter> [CR=<corner radius>] [FL=<flute length>] [SD=<shank diameter>] [ANGLE=<point angle>] [TAPER=<taper angle>] [SO=<stickout>] [HOLDER=<segments>])
```

Written at every tool change, before the first move with that tool. A free-text comment just before
it (e.g. `(1/4 end mill)`) is taken as the tool's description.

| Key | Meaning |
|---|---|
| `T` | Tool number. |
| `TYPE` | Tool family, from the table below. Leave it out when the family is unknown: the tool is then simulated by its diameter and corner radius. |
| `D` | Cutting diameter. For tapered tools: the diameter at the tip (for a ball, the ball's diameter). |
| `CR` | Corner radius. `0` or missing: sharp corner. A flat tool with `CR > 0` is simulated as a bull nose. |
| `FL` | Flute length: only this much of the tool, from the tip, cuts. Missing: the tool cuts all the way up. |
| `SD` | Shank diameter, above the flutes. `0` or missing: the cutting diameter. The shank never cuts. |
| `ANGLE` | Included point angle of pointed tools (`DRILL`, `CENTER`, `SPOT_DRILL`, `COUNTER`, `CHAMFER`, `V`). `0` or missing: the type's default. |
| `TAPER` | Taper of the sides of tapered tools, per side (`0` = straight sides). |
| `SO` | Tool stickout from tool tip to holder nose (active units). |
| `HOLDER` | Revolved tool holder profile as comma-separated bottom-up segments `d0-d1xh[:finish]` (active units; finish: `nut`, `steel`, `dark`, `knurled`). |

### Tool types

| `TYPE` | Tool | Simulated as | Default `ANGLE` |
|---|---|---|---|
| `FLAT` | Flat end mill | flat | |
| `BALL` | Ball end mill | ball | |
| `BULL` | Bull nose end mill (`CR`) | bull nose | |
| `TAPER_FLAT` | Tapered flat end mill (`TAPER`) | flat, tapered sides | |
| `TAPER_BALL` | Tapered ball end mill (`TAPER`) | ball, tapered sides | |
| `TAPER_BULL` | Tapered bull nose end mill (`CR`, `TAPER`) | bull nose, tapered sides | |
| `DRILL` | Twist drill | point | 118 |
| `CENTER` | Center drill | point | 90 |
| `SPOT_DRILL` | Spot drill | point | 90 |
| `COUNTER` | Countersink | point | 90 |
| `COUNTERBORE` | Counterbore | flat | |
| `REAMER` | Reamer | flat | |
| `BORE` | Boring bar / boring head | flat | |
| `TAP` | Tap | flat | |
| `RADIUS` | Corner rounding mill | flat | |
| `THREAD_SP` | Single-point thread mill | flat | |
| `THREAD_MP` | Multi-point thread mill | flat | |
| `DOVETAIL` | Dovetail cutter | flat | |
| `WOODRUFF` | Woodruff / keyway / T-slot cutter (`SD` < `D`) | flat, narrow neck | |
| `LOLLIPOP` | Lollipop (undercut ball) | ball | |
| `FACE` | Face mill | flat | |
| `CHAMFER` | Chamfer mill | point | 90 |
| `V` | V-bit / engraver | point | 90 |

### Examples

```
(1/4 end mill)
(TOOL T1 TYPE=FLAT D=6.35 CR=0 FL=19. SD=6.35)
(TOOL T2 TYPE=WOODRUFF D=20. CR=0 FL=3. SD=8.)
(TOOL T3 TYPE=DRILL D=5. CR=0 FL=40. SD=5. ANGLE=118.)
(TOOL T4 TYPE=TAPER_BALL D=1. CR=0.5 FL=20. SD=6. TAPER=1.5)
```

## Older forms, still read

- `TYPE=FLAT|BALL|V` and `ANGLE=` as above, without the other keys.
- Separate lines after the `(TOOL ...)` line, written by earlier versions of GRBL-Post:
  `(TOOL_CR=...)`, `(TOOL_FL=...)`, `(TOOL_SD=...)`, `(TOOL_TYPE=<CAMWorks code>)`,
  `(TOOL_SHAPE=<name>)`, `(TOOL_ANGLE=...)`.
- Free-text tool descriptions such as `(1/4 60 deg v-bit)` when there is no `(TOOL ... D=)` line.
