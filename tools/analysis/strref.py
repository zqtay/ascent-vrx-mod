# find code refs (adrp+add) to strings; disassemble containing function with annotations
import sys, struct
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
path=sys.argv[1]; f=open(path,'rb'); e=ELFFile(f); raw=open(path,'rb').read()
segs=[(s['p_vaddr'],s['p_offset'],s['p_filesz']) for s in e.iter_segments() if s['p_type']=='PT_LOAD']
def v2o(a):
    for v,o,sz in segs:
        if v<=a<v+sz: return o+a-v
def cstr(a):
    o=v2o(a)
    if o is None: return None
    b=raw[o:o+120].split(b'\0')[0]
    return b.decode('latin1') if len(b)>=2 and all(32<=c<127 or c in(9,10) for c in b) else None
plt={}
rp=e.get_section_by_name('.rela.plt'); ps=e.get_section_by_name('.plt'); ds=e.get_section(rp['sh_link'])
for i,r in enumerate(rp.iter_relocations()): plt[ps['sh_addr']+32+16*i]=ds.get_symbol(r['r_info_sym']).name
txt=e.get_section_by_name('.text'); tb=txt['sh_addr']; td=txt.data()
md=Cs(CS_ARCH_ARM64,CS_MODE_ARM); md.skipdata=True
insns=list(md.disasm(td,tb)); idx={i.address:n for n,i in enumerate(insns)}
# function starts: stp x29, x30, [sp, #-N]! or sub sp after ret
starts=set()
for n,i in enumerate(insns):
    if i.mnemonic=='stp' and i.op_str.startswith('x29, x30, [sp, #-') and i.op_str.endswith('!'): starts.add(i.address)
    if i.mnemonic=='sub' and i.op_str.startswith('sp, sp') and n>0 and insns[n-1].mnemonic in('ret','b'): starts.add(i.address)
for n,i in enumerate(insns):
    if i.mnemonic=='bl' and i.op_str.startswith('#'): 
        t=int(i.op_str[1:],16)
        if t not in plt: starts.add(t)
S=sorted(starts)
import bisect
def fstart(a): return S[bisect.bisect_right(S,a)-1]
def annotate(i,regs):
    ops=i.op_str.split(', ')
    if i.mnemonic=='adrp': regs[ops[0]]=int(ops[1][1:],16)
    if i.mnemonic=='add' and len(ops)==3 and ops[2].startswith('#') and ops[1] in regs:
        v=regs[ops[1]]+int(ops[2][1:],16); s=cstr(v); return repr(s) if s else hex(v)
    if i.mnemonic in('bl','b') and ops[0].startswith('#'):
        t=int(ops[0][1:],16); return plt.get(t) or ('sub_%x'%t if i.mnemonic=='bl' else '')
    return ''
def dis(fa,maxn=4000,only=False):
    n=idx[fa]; regs={}
    nxt=S[bisect.bisect_right(S,fa)] if bisect.bisect_right(S,fa)<len(S) else fa+0x4000
    while n<len(insns) and insns[n].address<nxt:
        i=insns[n]; c=annotate(i,regs)
        if not only or c: print('  %x: %-6s %-34s %s'%(i.address,i.mnemonic,i.op_str,('; '+c) if c else ''))
        n+=1
mode=sys.argv[2]
if mode=='find':
    pats=sys.argv[3].split('|')
    regs={}
    for i in insns:
        c=annotate(i,regs)
        if c and any(p in c for p in pats): print('%x in sub_%x: %s'%(i.address,fstart(i.address),c))
elif mode=='dis':
    dis(int(sys.argv[3],16), only=(len(sys.argv)>4))
