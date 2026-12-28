# SPDX-License-Identifier: GPL-2.0-only
#
# ZTE ZXHN F7600T V1.1 (ZX279131, 512 MiB DDR3, 256 MiB SPI-NAND,
# 4x GbE, dual PCIe MTK Wi-Fi 6, USB3 + USB2, GN28L97 BOSA)
#
# Target: target/linux/zx279131/image/boards/zte_f7600t.mk
#
# First version emits initramfs.itb only (IMAGES :=), no sysupgrade.bin,
# matching the bring-up policy for F4610U / F7610M0 / F7610U on ZWRT next.

define Device/zte_f7600t
  $(Device/zx279131-onu)
  DEVICE_VENDOR := ZTE
  DEVICE_MODEL := ZXHN F7600T V1.1
  DEVICE_DTS := zx279131-zte-f7600t
  SUPPORTED_DEVICES += zte,f7600t
  DEVICE_PACKAGES += kmod-mt7915e kmod-mt7916-firmware wpad-openssl zte-wlan-caldata
  IMAGES :=
endef
TARGET_DEVICES += zte_f7600t
