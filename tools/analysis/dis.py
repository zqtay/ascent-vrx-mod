import sys, bisect
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
path=sys.argv[1]; f=open(path,'rb'); e=ELFFile(f)
syms={}; byaddr=[]
for sym in e.get_section_by_name('.symtab').iter_symbols():
    if sym['st_value']: 
        syms[sym.name]=(sym['st_value'],sym['st_size'])
        if sym['st_info']['type'] in ('STT_FUNC','STT_OBJECT'): byaddr.append((sym['st_value'],sym.name))
byaddr.sort(); starts=[b[0] for b in byaddr]
def name(a):
    i=bisect.bisect_right(starts,a)-1
    if i<0: return None
    s,n=byaddr[i]; return n if s==a else '%s+%#x'%(n,a-s)
def readstr(a):
    for seg in e.iter_segments():
        if seg['p_type']=='PT_LOAD' and seg['p_vaddr']<=a<seg['p_vaddr']+seg['p_filesz']:
            f.seek(seg['p_offset']+a-seg['p_vaddr']); b=f.read(100).split(b'\0')[0]
            if len(b)>=3 and all(32<=c<127 or c in (9,10) for c in b): return b.decode().replace('\n','\n')
md=Cs(CS_ARCH_ARM64,CS_MODE_ARM); md.skipdata=True
plt={}
rp=e.get_section_by_name('.rela.plt'); ps=e.get_section_by_name('.plt'); ds=e.get_section(rp['sh_link'])
for i,r in enumerate(rp.iter_relocations()): plt[ps['sh_addr']+32+16*i]=ds.get_symbol(r['r_info_sym']).name
for fn in sys.argv[2].split(','):
    a,sz=syms[fn]; print('=== %s @%#x size %#x'%(fn,a,sz))
    f.seek(0); txt=e.get_section_by_name('.text'); off=a-txt['sh_addr']+txt['sh_offset']; f.seek(off); code=f.read(sz)
    regs={}
    for ins in md.disasm(code,a):
        c=''; ops=ins.op_str.split(', ')
        if ins.mnemonic=='adrp': regs[ops[0]]=int(ops[1][1:],16)
        if ins.mnemonic in('add','ldr') and len(ops)>=2:
            base=ops[1].strip('[') if ins.mnemonic=='ldr' else ops[1]
            if base in regs and ins.mnemonic=='add' and ops[2].startswith('#'):
                v=regs[base]+int(ops[2][1:],16); s=readstr(v); c='; '+(repr(s) if s else (name(v) or hex(v)))
        if ins.mnemonic in('bl','b') and ops[0].startswith('#'):
            t=int(ops[0][1:],16); c='; '+(plt.get(t) or name(t) or '')
        print('  %x: %-6s %-30s %s'%(ins.address,ins.mnemonic,ins.op_str,c))
