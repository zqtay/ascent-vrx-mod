import sys, struct, os, lzo
img, outdir = sys.argv[1], sys.argv[2]
d = open(img,'rb').read()
flash = open(os.path.join(outdir,'flash_full.bin'),'rb').read()
# verify my decoder against python-lzo for every chunk
o=0x40578; i=0
while o<0x407d8:
    fo,fl,cs,ds=struct.unpack_from('<4Q',d,o); o+=32
    ref=lzo.decompress(d[0x80+fo:0x80+fo+cs],False,ds)
    assert ref==flash[fl:fl+ds], i; i+=1
print("python-lzo matches custom decoder for", i, "chunks")
pdir=os.path.join(outdir,'partitions'); os.makedirs(pdir,exist_ok=True)
o=0x402a0
while o<0x40578:
    name=d[o:o+0x20].split(b'\0')[0].decode()
    off,size,active=struct.unpack_from('<QQI',d,o+0x20)
    blob=flash[off:off+size]
    used = len(blob.rstrip(b'\xff'))
    if active:
        open(os.path.join(pdir,name+'.bin'),'wb').write(blob[:used] if used else b'')
    print("%-10s off=%#010x size=%#09x active=%d used=%#x" % (name,off,size,active,used))
    o+=0x34
