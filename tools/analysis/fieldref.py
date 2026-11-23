import sys, bisect
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
e=ELFFile(open(sys.argv[1],'rb')); base=int(sys.argv[2],16); offs=[int(x,16) for x in sys.argv[3].split(',')]
t=e.get_section_by_name('.text'); md=Cs(CS_ARCH_ARM64,CS_MODE_ARM); md.skipdata=True
regs={}; prev=[]
for i in md.disasm(t.data(),t['sh_addr']):
    ops=i.op_str.split(', ')
    if i.mnemonic=='adrp': regs[ops[0]]=int(ops[1][1:],16)
    elif i.mnemonic=='add' and len(ops)==3 and ops[2].startswith('#') and ops[1] in regs: regs[ops[0]]=regs[ops[1]]+int(ops[2][1:],16)
    elif i.mnemonic.startswith(('str','ldr','stp')) and '[' in i.op_str:
        m=i.op_str[i.op_str.index('[')+1:].rstrip(']!').split(', ')
        r=m[0]; o=int(m[1][1:],16) if len(m)>1 and m[1].startswith('#') else 0
        if regs.get(r)==base and o in offs: print('%x: %s %s'%(i.address,i.mnemonic,i.op_str))
    if ops and ops[0] in regs and i.mnemonic not in('adrp','add'): regs.pop(ops[0],None)
