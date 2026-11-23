import sys, math, re, struct
d = open(sys.argv[1],'rb').read()
print("size", len(d), hex(len(d)))
# entropy per 1MB block
B=1<<20
for i in range(0,len(d),B):
    c=d[i:i+B]; f=[0]*256
    for b in c: f[b]+=1
    e=-sum(x/len(c)*math.log2(x/len(c)) for x in f if x)
    print(f"{i:#010x} H={e:.3f}")
sigs={b'hsqs':'squashfs',b'\x1f\x8b\x08':'gzip',b'\x27\x05\x19\x56':'uImage',b'\xd0\x0d\xfe\xed':'FDT',b'\x7fELF':'ELF',b'\x5d\x00\x00':'lzma?',b'\xfd7zXZ':'xz',b'UBI#':'UBI',b'\x85\x19':'jffs2',b'OTRA':'OTRA',b'ASW\x00':'ASW',b'BZh':'bzip2',b'\x89LZO':'lzo',b'(\xb5/\xfd':'zstd',b'-----BEGIN':'pem'}
for s,n in sigs.items():
    hits=[m.start() for m in re.finditer(re.escape(s),d)]
    if n in('lzma?','jffs2'): continue
    if hits: print(n,len(hits),[hex(h) for h in hits[:10]])
strs=re.findall(rb'[\x20-\x7e]{10,}',d)
print("strings>=10:",len(strs))
for s in strs[:80]: print(s[:100])
