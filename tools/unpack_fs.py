import os, sys
os.chown = lambda *a, **k: None  # Windows: no chown
import lz4.block
from PySquashfsImage import compressor as C
C.LZ4Compressor.uncompress = lambda self, src, size, outsize: lz4.block.decompress(src, uncompressed_size=outsize)
mode = sys.argv[1]
if mode == 'sqfs':
    from PySquashfsImage import SquashFsImage
    from PySquashfsImage.extract import extract_dir
    img = SquashFsImage.from_file(sys.argv[2]); extract_dir(img.root, sys.argv[3]); img.close()
else:
    from ubireader.scripts.ubireader_extract_files import main
    sys.argv = ['x', '-k', '-o', sys.argv[3], sys.argv[2]]; main()
