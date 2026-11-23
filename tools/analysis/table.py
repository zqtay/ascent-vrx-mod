import sys, struct
d=open(sys.argv[1],'rb').read()
# walk backwards from table end at 0x407d8 in 32-byte records
end=0x407d8
recs=[]
o=end-32
while o>0x2a0:
    fo,fl,cs,ds=struct.unpack_from('<4Q',d,o)
    if cs==0 or ds==0 or ds>0x10000000 or cs>0x10000000: break
    recs.insert(0,(o,fo,fl,cs,ds)); o-=32
print("table starts", hex(o+32), "records", len(recs))
print("bytes before table:"); print(d[o-0x40+32:o+32].hex(' '))
for r in recs: print(" rec@%#x file_off=%#010x flash=%#010x comp=%#09x decomp=%#09x first=%s"%(r[0],r[1],r[2],r[3],r[4],d[r[1]+0x80:r[1]+0x88].hex(' ')))
