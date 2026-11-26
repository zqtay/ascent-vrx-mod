/*
 * statusd.h - declarations of statusd's own files (the shared ones are in ../common/common.h).
 */
#ifndef MODS_STATUSD_H
#define MODS_STATUSD_H

#include "../common/common.h"

/* ---- serial.c: status requests over the USB serial port ------------------------------- */

/* Starts watching the request file's folder with inotify. Returns the inotify fd, or -1 if
 * inotify isn't available (the main loop then polls). */
int serial_watch_init(void);

/* Reads the pending inotify events. Returns 1 if one of them concerns the request file. */
int serial_watch_drain(void);

/* Looks at the request file: if it is complete and valid, answers it on the serial port and
 * deletes it; if it stays incomplete or invalid for 10 s, deletes it. Cheap when absent. */
void serial_check_request(void);

#endif
