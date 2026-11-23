# Caddx Ascent VRX firmware unpack tools

Format notes (Ascent_G_Gnd_18_21_10.img):
- 0x000 `ASW\0` + u32 version fields (5, 18, 21, 10)
- 0x080 `OTRA` (Artosyn OTA) header; payload size at 0x90
- 0x100 SDK version string ("0.16.02-15")
- 0x180..0x2a0 288 high-entropy bytes: probably a signature. It did NOT verify against
  /etc/artosyn_upgrade_public_rsa2048.pem using standard PKCS#1 v1.5 or PSS padding.
- 0x2a0.. uncompressed AArch64 SPL
- 0x402a0 partition table: 14 x 0x34-byte entries {char name[32]; u64 off; u64 size; u32 active}
- 0x40578 chunk table: 19 x {u64 file_off(+0x80); u64 flash_addr; u64 comp_size; u64 decomp_size}
- Chunks: raw LZO1X (no header), written to SPI-NAND at flash_addr

Usage (Python 3 with: ubi_reader PySquashfsImage python-lzo lz4):
    python extract.py  <img> extracted          # LZO chunks -> flash_full.bin
    python carve.py    <img> extracted          # verify + carve active partitions
    python unpack_fs.py sqfs  <vol.ubifs> out   # userapp (squashfs, LZ4)
    python unpack_fs.py ubifs <vol.ubifs> out   # usr_data / fpv_data (UBIFS)
UBI volumes: ubireader_extract_images -o ubi_vols partitions/<name>.bin
