import sys, re
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
path, targets = sys.argv[1], sys.argv[2].split(',')
f = open(path, 'rb'); e = ELFFile(f)
text = e.get_section_by_name('.text'); tbase = text['sh_addr']; tdata = text.data()
syms = {}; byaddr = []
for secname in ('.symtab', '.dynsym'):
    s = e.get_section_by_name(secname)
    if not s: continue
    for sym in s.iter_symbols():
        if sym['st_info']['type'] == 'STT_FUNC' and sym['st_value']:
            syms[sym.name] = (sym['st_value'], sym['st_size']); byaddr.append((sym['st_value'], sym['st_size'], sym.name))
# PLT stubs: map via .rela.plt
plt = {}
rp = e.get_section_by_name('.rela.plt'); pltsec = e.get_section_by_name('.plt')
if rp and pltsec:
    ds = e.get_section_by_name(rp['sh_link'] and e.get_section(rp['sh_link']).name)
    for i, r in enumerate(rp.iter_relocations()):
        name = ds.get_symbol(r['r_info_sym']).name
        plt[pltsec['sh_addr'] + 32 + 16 * i] = name
for n, a in plt.items(): pass
byaddr.sort()
import bisect
starts = [b[0] for b in byaddr]
def owner(a):
    i = bisect.bisect_right(starts, a) - 1
    return byaddr[i][2] if i >= 0 else '?'
md = Cs(CS_ARCH_ARM64, CS_MODE_ARM); md.skipdata = True
taddr = {}
for t in targets:
    if t in syms: taddr[syms[t][0]] = t
    for a, n in plt.items():
        if n == t: taddr[a] = t + '@plt'
print('resolved:', {v: hex(k) for k, v in taddr.items()})
for ins in md.disasm(tdata, tbase):
    if ins.mnemonic in ('bl', 'b', 'adr', 'adrp') and ins.op_str.startswith('#'):
        tgt = int(ins.op_str[1:], 16)
        if tgt in taddr: print('  %s called from %s @%#x (%s)' % (taddr[tgt], owner(ins.address), ins.address, ins.mnemonic))
