import sys,re,struct
d=open(sys.argv[1],'rb').read()
reg=d[0x2a0:0x40578]
for m in re.finditer(rb'[a-zA-Z_][a-zA-Z0-9_\-\.]{2,}\x00',reg):
    o=0x2a0+m.start()
    print(hex(o), m.group()[:-1].decode(), d[o-0x20:o].hex(' '), '|', d[o+0x20:o+0x40].hex(' '))
