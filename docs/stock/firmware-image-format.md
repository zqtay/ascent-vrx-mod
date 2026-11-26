# Firmware image format (`Ascent_G_Gnd_18_21_10.img`)

File size: 47,134,266 bytes (`0x2cf363a`). Only the chunk payloads are compressed; nothing is encrypted.

## Layout

| Offset | Size | Contents |
|---|---|---|
| `0x000` | 0x80 | Caddx `ASW\0` wrapper: magic, then u32 version fields `5, 18, 21, 10` |
| `0x080` | — | `OTRA` header (Artosyn OTA; "ARTO" byte-swapped). u32 at `0x90` = payload size (`0x2cf339a`) |
| `0x100` | — | SDK version string `0.16.02-15` |
| `0x180` | 0x120 | 288 high-entropy bytes, probably a signature (see below) |
| `0x2a0` | ~0x40000 | Uncompressed AArch64 U-Boot SPL (first-stage bootloader) |
| `0x402a0` | 14 × 0x34 | Partition table |
| `0x40578` | 19 × 0x20 | Chunk table |
| `0x407d8` … end | — | LZO1X-compressed chunks |

### Partition table (`0x402a0`)

Entry (0x34 bytes): `char name[32]; u64 flash_offset; u64 size; u32 active`.
`active=1` marks the A-slot that this OTA writes. The B-slots are listed but not included.

| Name | Flash offset | Size | In OTA | Contents |
|---|---|---|---|---|
| vendor | `0x00180000` | 0x080000 | ✅ | Vendor / boot params (starts with `OTRA`) |
| factory | `0x00200000` | 0x600000 | — | Factory data (not in OTA) |
| bl31 | `0x00800000` | 0x080000 | ✅ | ARM Trusted Firmware |
| env0 / env1 | `0x00880000` / `0x008e0000` | 0x060000 | env0 | U-Boot environment |
| uboot0 / uboot1 | `0x00940000` / `0x00a40000` | 0x100000 | uboot0 | U-Boot |
| kernel | `0x00b40000` | 0x600000 | ✅ | uImage "Sirius5", LZ4-frame compressed Linux 4.9.38 |
| dtb | `0x01140000` | 0x060000 | ✅ | Device tree ("Artosyn, Proxima Development Board") |
| userapp0 / 1 | `0x011a0000` / `0x026a0000` | 0x1500000 | userapp0 | UBI → squashfs (LZ4) root filesystem |
| usr_data0 / 1 | `0x03ba0000` / `0x051a0000` | 0x1600000 | usr_data0 | UBI → UBIFS, mounted at `/usrdata` |
| fpv_data | `0x067a0000` | 0x1600000 | ✅ | UBI → UBIFS, contains `GlassesUI` |

### Chunk table (`0x40578`)

Entry (0x20 bytes): `u64 file_offset; u64 flash_addr; u64 comp_size; u64 decomp_size`.

- `file_offset` is relative to the `OTRA` header at **0x80**.
- Chunks are consecutive and decompress to at most 4 MB each.
- Each chunk is **raw LZO1X** with no header. This was verified byte for byte against `python-lzo` for all 19 chunks.

### Signature (open question)

The upgraders (`artosyn_upgrade`, `ar_fpv_upgrade`) check an RSA-2048 signature (`do_verify_image`) using `/etc/artosyn_upgrade_public_rsa2048.pem`. Despite the name, that file is **DER**, not PEM.

The 288 bytes at `0x180` did **not** verify against that key with PKCS#1 v1.5 or PSS at any offset in the first 0x400 bytes, in either byte order. It may use a different key, a custom format, or a different signed region. This was not needed for the work so far, because modifications go through the writable `/usrdata` partition rather than a reflash.

## Extraction procedure

The `extracted/` folder is **not in the git repository**: it's Caddx/Artosyn proprietary firmware. Recreate it from your own copy of the official image:

1. Download the official VRX firmware `Ascent_G_Gnd_18_21_10.img` from Caddx (it's also what the Caddx PC Tool flashes) and put it in the repository root. All offsets and addresses in these docs are for **18.21.10**.
2. Set up the Python environment as described in [tooling.md](../tooling.md#environment-setup-windows).
3. From the repository root, with the venv active (Git Bash; in PowerShell expand the `*.ubifs` names yourself):

```
python tools/firmware/extract.py  Ascent_G_Gnd_18_21_10.img extracted     # LZO chunks -> extracted/flash_full.bin + chunkNN files
python tools/firmware/carve.py    Ascent_G_Gnd_18_21_10.img extracted     # verify vs python-lzo, write extracted/partitions/<name>.bin
ubireader_extract_images -o extracted/ubi_vols extracted/partitions/userapp0.bin
ubireader_extract_images -o extracted/ubi_vols extracted/partitions/usr_data0.bin
ubireader_extract_images -o extracted/ubi_vols extracted/partitions/fpv_data.bin
python tools/firmware/unpack_fs.py sqfs  extracted/ubi_vols/userapp0.bin/*.ubifs  extracted/fs/userapp
python tools/firmware/unpack_fs.py ubifs extracted/ubi_vols/usr_data0.bin/*.ubifs extracted/fs/usr_data
python tools/firmware/unpack_fs.py ubifs extracted/ubi_vols/fpv_data.bin/*.ubifs  extracted/fs/fpv_data
python -c "import lz4.frame; open('extracted/kernel_Image','wb').write(lz4.frame.decompress(open('extracted/partitions/kernel.bin','rb').read()[0x80:]))"
```

The last line decompresses the kernel (an LZ4 frame at offset 0x80 of `kernel.bin`); verified to reproduce `kernel_Image` exactly (12,357,640 bytes).

Expected result: 596 files, about 349 MB. Spot check: `extracted/fs/usr_data/fpv/fpv_gnd_run.sh` has md5 `7b13408dff4d4b284fbc7d27a0abb0c2`.

Windows workarounds in `unpack_fs.py`:
- `ubi_reader` calls `os.chown`, which Windows doesn't have, so it's replaced with a no-op.
- PySquashfsImage decodes LZ4 with the frame API, but squashfs uses LZ4 **block** format, so it's patched to use `lz4.block`.

## Extracted layout

```
extracted/
  flash_full.bin            rebuilt 119 MB flash image (0xff where not in OTA)
  chunkNN_flash_XXXX.bin    each decompressed chunk
  partitions/<name>.bin     active partitions, trailing 0xff trimmed
  ubi_vols/                 UBI volumes
  fs/userapp/               root filesystem (squashfs)
  fs/usr_data/              /usrdata (UBIFS)
  fs/fpv_data/              GlassesUI
  kernel_Image              decompressed Linux kernel
```
