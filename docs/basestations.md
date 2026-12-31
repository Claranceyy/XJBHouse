# Base stations

[Back to the README](../README.md)

Use one generation of base stations in each tracking space. Turn on either the 1.0 stations or the 2.0 stations. If you previously used the experimental switching mode, update the driver and restart the runtime. Your saved room calibration is preserved.

- [lhbs: up to 4 Lighthouse 1.0 base stations](#lhbs-up-to-4-lighthouse-10-base-stations)
  - [Flashing](#flashing)
  - [Setting the channels](#setting-the-channels)

## lhbs: up to 4 Lighthouse 1.0 base stations

> [!CAUTION]
> **Only for Lighthouse 1.0 base stations** (the ones that came with the original HTC Vive). It will brick 2.0 base stations.

lhbs is a custom open source firmware for HTC 1.0 basestations. It implements the base functionality such as using A/b/c channels and **using more than 2 basestations together with the multi-station mode**

### Flashing

<img src="../images/installer-base-station.png" alt="Flashing lhbs" width="640">

1. In the installer, go to **Install or Update Firmware > 1.0 Base Stations** and confirm that it's a 1.0 base station.
2. Unplug the base station's power cable.
3. Hold the button on the back, plug the micro USB cable into your PC, then plug the power cable in and let go of the button.
4. The installer finds it and writes the firmware.
5. When it asks, hold the button again and plug the power back in, so it can check what was written.

A 1.0 base station can't be bricked this way and **Restore Firmware > 1.0 Base Stations** restores the original firmware.

### Setting the channels
Press the button on the back of the base station to change its channel. With lhbs, it goes `A` -> `b` -> `c` -> `1` -> `2` -> `3` -> `4` and back to `A`. The channel is saved, so you only need to do this once.

- `A`, `b` and `c` are the normal channels and work exactly like the stock firmware (for 1 or 2 base stations).
- `1` to `4` are the multi-station channels, for 2 to 4 base stations:
  - Set **one** base station to `1`. This is the master.
  - Give every other base station a different number (`2`, `3`, `4`). Two base stations on the same number won't work.
  - Every base station has to see the master's light, since that's how they stay in sync (sync cables don't work in this mode).
  - You don't have to use every number. For 3 base stations, `1` `2` `3` is fine, and they share the sweeps between the 3 of them automatically.
- Don't mix the normal and the multi-station channels in one room. Either all of them are on `A`/`b`/`c`, or all of them are on `1`-`4`.

openhouse detects the multi-station mode by itself, nothing needs to be set in the driver. The stock SteamVR driver can't use the multi-station channels, so switch back to `A`/`b`/`c` if you go back to it.
