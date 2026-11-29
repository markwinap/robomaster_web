#!/usr/bin/env python3
"""duml_bus_bridge — expose the S1's internal DUML message bus on the LAN.

Why this exists: the S1 firmware (00.06.0521) never binds the network SDK
ports (30030 proxy / 20020 commands) — verified via /proc/net/udp on the
device. DUML lives only on the on-device abstract unix bus (@/duss/mb/*),
which is also what DJI's own deployed SDK (gen-A) uses. This bridge
terminates the UDP side the gateway speaks and relays frames verbatim to
the bus, so the web portal connects to the robot unchanged.

Run ON the robot (uses its built-in python):
    /data/rmtools/shim/python /data/local/tmp/duml_bus_bridge.py

Deploy from the dev machine:
    tools/deploy-bridge.sh <robot-ip>

Single-client by design: bus replies/pushes go back to the last UDP peer.
"""
import os
import select
import socket
import sys

BUS_SLOT = '\0/duss/mb/0x906'    # scratch_script host slot — free, ACK-able
BUS_ROUTER = '\0/duss/mb/0x900'  # dji_hdvt_uav mb router (SDK default target)
CMD_PORT = 20020
PROXY_PORT = 30030


def daemonize(log_path):
    """Classic double-fork; os.setsid() so dropbear's session cleanup can't
    reach us (the robot has no nohup/setsid binaries)."""
    if os.fork() > 0:
        os._exit(0)
    os.setsid()
    if os.fork() > 0:
        os._exit(0)
    log = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    devnull = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(log if fd else devnull, fd)


def main():
    bus = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    bus.bind(BUS_SLOT)

    def udp(port):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(('0.0.0.0', port))
        return s

    udp_cmd, udp_proxy = udp(CMD_PORT), udp(PROXY_PORT)
    socks = [bus, udp_cmd, udp_proxy]
    peer = None  # last UDP peer — the gateway's single session socket
    print('duml bus bridge up: udp %d,%d -> %s' % (CMD_PORT, PROXY_PORT, BUS_SLOT[1:]),
          flush=True)

    while True:
        for s in select.select(socks, [], [])[0]:
            data, addr = s.recvfrom(4096)
            if s is bus:
                if peer is not None and data:
                    udp_cmd.sendto(data, peer)
            elif data:
                peer = addr
                bus.sendto(data, BUS_ROUTER)


if __name__ == '__main__':
    if '--daemon' in sys.argv:
        daemonize('/data/local/tmp/bridge.log')
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
