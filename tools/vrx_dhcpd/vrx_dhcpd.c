/*
 * Minimal DHCP server for the Caddx Ascent VRX USB network (usb0, 192.168.3.102/24).
 *
 * Purpose: let an Android phone (USB host, RNDIS) get an IP automatically so it can open
 * rtsp://192.168.3.102/live.ch01. Gives out 192.168.3.20 - .29 (one per MAC), netmask only:
 * no router and no DNS, so the phone keeps using Wi-Fi / mobile data for the internet.
 *
 * Usage: vrx_dhcpd [ifname]      (default usb0; waits for the interface to exist)
 * Build: python -m ziglang cc -target aarch64-linux-gnu.2.25 -O2 -o vrx_dhcpd vrx_dhcpd.c
 */
#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define SERVER_IP   "192.168.3.102"
#define NETMASK     "255.255.255.0"
#define POOL_BASE   20            /* 192.168.3.20 ... */
#define POOL_SIZE   10
#define LEASE_SECS  86400

#define DHCPDISCOVER 1
#define DHCPOFFER    2
#define DHCPREQUEST  3
#define DHCPDECLINE  4
#define DHCPACK      5
#define DHCPNAK      6
#define DHCPRELEASE  7
#define DHCPINFORM   8

struct bootp {
    uint8_t op, htype, hlen, hops;
    uint32_t xid;
    uint16_t secs, flags;
    uint32_t ciaddr, yiaddr, siaddr, giaddr;
    uint8_t chaddr[16];
    uint8_t sname[64];
    uint8_t file[128];
    uint8_t magic[4];
    uint8_t options[312];
} __attribute__((packed));

static uint8_t lease_mac[POOL_SIZE][6];
static int lease_used[POOL_SIZE];

static uint32_t pool_ip(int i)
{
    struct in_addr a;
    inet_aton(SERVER_IP, &a);
    return (a.s_addr & htonl(0xffffff00)) | htonl(POOL_BASE + i);
}

static int lease_for(const uint8_t *mac)
{
    for (int i = 0; i < POOL_SIZE; i++)
        if (lease_used[i] && !memcmp(lease_mac[i], mac, 6))
            return i;
    for (int i = 0; i < POOL_SIZE; i++)
        if (!lease_used[i]) {
            lease_used[i] = 1;
            memcpy(lease_mac[i], mac, 6);
            return i;
        }
    return 0; /* pool full: reuse first slot */
}

static const uint8_t *find_opt(const struct bootp *p, int len, uint8_t code, uint8_t *olen)
{
    const uint8_t *o = p->options, *end = (const uint8_t *)p + len;
    while (o < end && *o != 255) {
        if (*o == 0) { o++; continue; }
        if (o + 1 >= end || o + 2 + o[1] > end) break;
        if (*o == code) { *olen = o[1]; return o + 2; }
        o += 2 + o[1];
    }
    return NULL;
}

static uint8_t *put_opt(uint8_t *o, uint8_t code, uint8_t len, const void *data)
{
    *o++ = code; *o++ = len;
    memcpy(o, data, len);
    return o + len;
}

int main(int argc, char **argv)
{
    const char *ifname = argc > 1 ? argv[1] : "usb0";
    setvbuf(stdout, NULL, _IOLBF, 0);

    int s = socket(AF_INET, SOCK_DGRAM, 0);
    int one = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    setsockopt(s, SOL_SOCKET, SO_BROADCAST, &one, sizeof(one));
    while (setsockopt(s, SOL_SOCKET, SO_BINDTODEVICE, ifname, strlen(ifname) + 1) < 0) {
        fprintf(stderr, "vrx_dhcpd: waiting for %s (%s)\n", ifname, strerror(errno));
        sleep(2);
    }
    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_port = htons(67);
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(s, (struct sockaddr *)&a, sizeof(a)) < 0) {
        perror("vrx_dhcpd: bind :67");
        return 1;
    }
    printf("vrx_dhcpd: serving %s, pool 192.168.3.%d-%d\n", ifname, POOL_BASE, POOL_BASE + POOL_SIZE - 1);

    struct in_addr srv, mask;
    inet_aton(SERVER_IP, &srv);
    inet_aton(NETMASK, &mask);

    for (;;) {
        struct bootp req, rep;
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        int n = recvfrom(s, &req, sizeof(req), 0, (struct sockaddr *)&from, &fl);
        if (n < 240 || req.op != 1 || req.hlen != 6 || memcmp(req.magic, "\x63\x82\x53\x63", 4))
            continue;
        uint8_t ol = 0;
        const uint8_t *t = find_opt(&req, n, 53, &ol);
        if (!t || ol != 1)
            continue;
        int type = t[0], reply_type = 0;
        int li = lease_for(req.chaddr);
        uint32_t ip = pool_ip(li);

        if (type == DHCPDISCOVER) {
            reply_type = DHCPOFFER;
        } else if (type == DHCPREQUEST) {
            const uint8_t *rq = find_opt(&req, n, 50, &ol);
            uint32_t want = req.ciaddr;
            if (rq && ol == 4) memcpy(&want, rq, 4);
            reply_type = (want == 0 || want == ip) ? DHCPACK : DHCPNAK;
        } else if (type == DHCPINFORM) {
            reply_type = DHCPACK;
            ip = 0;
        } else {
            if (type == DHCPRELEASE) lease_used[li] = 0;
            continue;
        }

        memset(&rep, 0, sizeof(rep));
        rep.op = 2; rep.htype = 1; rep.hlen = 6;
        rep.xid = req.xid;
        rep.flags = req.flags;
        rep.ciaddr = (type == DHCPINFORM) ? req.ciaddr : 0;
        rep.yiaddr = (reply_type == DHCPNAK) ? 0 : ip;
        rep.siaddr = srv.s_addr;
        memcpy(rep.chaddr, req.chaddr, 16);
        memcpy(rep.magic, "\x63\x82\x53\x63", 4);
        uint8_t *o = rep.options;
        uint8_t mt = reply_type;
        o = put_opt(o, 53, 1, &mt);
        o = put_opt(o, 54, 4, &srv.s_addr);
        if (reply_type != DHCPNAK) {
            uint32_t lease = htonl(LEASE_SECS);
            o = put_opt(o, 1, 4, &mask.s_addr);
            if (type != DHCPINFORM) o = put_opt(o, 51, 4, &lease);
        }
        *o++ = 255;
        int len = (int)(o - (uint8_t *)&rep);
        if (len < 300) len = 300;

        struct sockaddr_in to = {0};
        to.sin_family = AF_INET;
        if (ntohs(from.sin_port) != 68) {           /* test client on another port: reply unicast */
            to = from;
        } else {
            to.sin_port = htons(68);
            to.sin_addr.s_addr = htonl(INADDR_BROADCAST);
        }
        sendto(s, &rep, len, 0, (struct sockaddr *)&to, sizeof(to));
        printf("vrx_dhcpd: %s from %02x:%02x:%02x:%02x:%02x:%02x -> %s %s\n",
               type == DHCPDISCOVER ? "DISCOVER" : type == DHCPREQUEST ? "REQUEST" : "INFORM",
               req.chaddr[0], req.chaddr[1], req.chaddr[2], req.chaddr[3], req.chaddr[4], req.chaddr[5],
               reply_type == DHCPOFFER ? "OFFER" : reply_type == DHCPACK ? "ACK" : "NAK",
               inet_ntoa(*(struct in_addr *)&rep.yiaddr));
    }
}
