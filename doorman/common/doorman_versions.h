/* The firmware versions this tree builds, for the firmware itself and for the host side: the driver
   warns about a dongle or radio older than these (the installer ships these same builds), and
   scripts/stage-firmwares.py reads DONGLE_FW_VERSION from here. */
#pragma once

#define DONGLE_FW_VERSION  0x0038
#define DML_VERSION_IDX    0x6A00002Fu        /* Valve nRF52 radios: SteamVR reads it as a unix time; keep it */
                                              /* newer than Valve's (0x5D27B2A9) so nothing "updates" it back */
#define DML_VERSION_HTC    0x0A000020u        /* HTC radios (Tracker 1.0 nRF51) */
/* The oldest radios this tree's dongles can talk to: the air codec (doorman_lh2p.h) changed with these, and a
   device on an older radio is kept from tracking until its radio is updated. Raise only with a codec change. */
#define DML_RADIO_MIN_IDX  0x6A00002Bu
#define DML_RADIO_MIN_HTC  0x0A00001Cu
/* The oldest dongle firmware that decodes those radios: the codec's LH2 period range (channels 15 and 16) changed
   with them, on both ends, and a pair on different sides of it loses step whenever such a base is in view. An older
   dongle is updated on its own (the driver opens the Doorman Firmware Updater). Raise with DML_RADIO_MIN_*.
   XJBHouse keeps 0x0036 here (above legacy XJB 0x0035 which predated the ch15/16 codec) while keeping
   DONGLE_FW_VERSION identical to upstream (0x0038) to avoid future upstream version collisions. */
#define DML_DONGLE_MIN     0x0036

/* --- XJBHouse extensions (kept at tail to avoid upstream version/opcode collisions) --- */
#define XJB_DONGLE_EXT_VERSION  3u
#define XJB_CMD_WIRED_TURN      0xE1u
#define XJB_REPORT_WIRED_IDLE   0x83u
#define XJB_WIRED_OFF  0u
#define XJB_WIRED_ARM  1u
#define XJB_WIRED_POLL 2u
#define XJB_CMD_RF_FLASH        0xE0u   /* vendor-tail opcode range 0xE0..0xEF (upstream uses 0x01..0x4F, 0xF0) */
#define XJB_RF_SUB_GET          0x00u
#define XJB_RF_SUB_COMMIT       0x01u
#define XJB_RF_F_HOME_MATCH     0x01u
#define XJB_RF_F_TUNING_MATCH   0x02u
#define XJB_RF_F_FLASH_VALID    0x04u
