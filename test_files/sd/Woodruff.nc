(STOCK L=60 W=30 H=20)
G0 G54 G17 G21 G40 G90 G94

(10 mm end mill: entry slot for the neck)
(TOOL T1 D=10.)
(TOOL_CR=0)
(TOOL_FL=25.)
(TOOL_TYPE=201.)
(TOOL_SHAPE=ENDMILL)
G90 G0 Z25.
M5
(MSG Change to T1)
M0
S12000 M3
G4 P3
G0 X-10. Y15.
Z5.
G1 Z-4. F200.
X70. F600.
G0 Z25.

(Woodruff 20 mm x 3 mm, 8 mm neck: horizontal slot under the top)
(TOOL T2 D=20.)
(TOOL_CR=0)
(TOOL_FL=3.)
(TOOL_SD=8.)
(TOOL_TYPE=214.)
(TOOL_SHAPE=KEYWAY)
G90 G0 Z25.
M5
(MSG Change to T2)
M0
S8000 M3
G4 P3
G0 X-20. Y15.
Z5.
G1 Z-7. F200.
X80. F300.
G0 Z25.
M5
M30
