(STOCK L=60 W=30 H=20)
G0 G54 G17 G21 G40 G90 G94

(10 mm end mill: entry slot for the neck)
(TOOL T1 TYPE=FLAT D=10. CR=0 FL=25. SD=10.)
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
(TOOL T2 TYPE=WOODRUFF D=20. CR=0 FL=3. SD=8.)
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
