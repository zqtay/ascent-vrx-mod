import sys, bisect, struct
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
path, targets = sys.argv[1], sys.argv[2].split(',')
f=open(path,'rb'); e=ELFFile(f)
text=e.get_section_by_name('.text'); tb=text['sh_addr']; td=text.data()
byaddr=[]; syms={}
for sym in e.get_section_by_name('.symtab').iter_symbols():
    if sym['st_info']['type']=='STT_FUNC' and sym['st_value']:
        byaddr.append((sym['st_value'],sym.name)); syms[sym.name]=sym['st_value']
byaddr.sort(); starts=[b[0] for b in byaddr]
owner=lambda a: byaddr[bisect.bisect_right(starts,a)-1][1]
want={syms[t]:t for t in targets}
md=Cs(CS_ARCH_ARM64,CS_MODE_ARM); md.skipdata=True; md.detail=False
regs={}
for ins in md.disasm(td,tb):
    m=ins.mnemonic; ops=ins.op_str.split(', ')
    if m=='adrp': regs[ops[0]]=int(ops[1][1:],16)
    elif m=='add' and len(ops)==3 and ops[2].startswith('#') and ops[1] in regs:
        v=regs[ops[1]]+int(ops[2][1:],16)
        if v in want: print('  &%s taken in %s @%#x'%(want[v],owner(ins.address),ins.address))
    elif m=='adr' and len(ops)>1 and ops[1].startswith('#') and int(ops[1][1:],16) in want: print('  &%s (adr) in %s @%#x'%(want[int(ops[1][1:],16)],owner(ins.address),ins.address))
# data pointers
for sec in e.iter_sections():
    if sec.name in ('.data','.data.rel.ro','.init_array','.rodata'):
        d=sec.data()
        for i in range(0,len(d)-7,8):
            v=struct.unpack_from('<Q',d,i)[0]
            if v in want: print('  &%s stored in %s @%#x'%(want[v],sec.name,sec['sh_addr']+i))
