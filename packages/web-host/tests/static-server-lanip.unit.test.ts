/**
 * @license
 * Copyright 2026 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

// The WebUI access URL advertises a LAN IP so a phone/browser can reach the
// desktop. The old logic returned the first non-internal IPv4 the OS listed,
// which on a multi-NIC box picks a VPN / benchmark adapter over the real LAN.
// These tests pin pickLanIP: skip unreachable ranges, put virtual machines, containers and
// tunnels behind real networks, prefer real private LANs.

import { describe, it, expect } from 'vitest';
import type { networkInterfaces } from 'node:os';
import { pickLanIP } from '../src/static-server.js';

type Nets = ReturnType<typeof networkInterfaces>;

// Minimal builder — only the fields pickLanIP reads (family/internal/address/netmask).
const iface = (address: string, internal = false, netmask = '255.255.255.0') =>
  ({ family: 'IPv4' as const, internal, address, netmask }) as unknown as NonNullable<Nets[string]>[number];

// A network that Hyper-V made for itself: the computer has its first address.
const hyperV = (address: string, netmask = '255.255.240.0') => iface(address, false, netmask);

describe('pickLanIP', () => {
  it('skips the RFC 2544 (198.18/15) tunnel adapter and returns the real LAN', () => {
    // The reported bug: a utility tunnel (Cloudflare WARP) was listed first.
    const nets: Nets = {
      utun3: [iface('198.18.1.0')],
      en0: [iface('192.168.2.88')],
    };
    expect(pickLanIP(nets)).toBe('192.168.2.88');
  });

  it('prefers a 192.168 LAN even when a 10/8 VPN is listed first', () => {
    const nets: Nets = {
      utun4: [iface('10.55.176.144')],
      en0: [iface('192.168.2.88')],
    };
    expect(pickLanIP(nets)).toBe('192.168.2.88');
  });

  it('ranks 192.168 > 172.16/12 > 10/8', () => {
    const nets: Nets = {
      a: [iface('10.0.0.5')],
      b: [iface('172.16.3.4')],
      c: [iface('192.168.1.10')],
    };
    expect(pickLanIP(nets)).toBe('192.168.1.10');
  });

  it('keeps OS order among equally-ranked (both 10/8) addresses', () => {
    // Physical NIC listed before the VPN — stable sort must preserve that.
    const nets: Nets = {
      en0: [iface('10.1.1.2')],
      utun4: [iface('10.55.176.144')],
    };
    expect(pickLanIP(nets)).toBe('10.1.1.2');
  });

  it('skips link-local 169.254/16', () => {
    const nets: Nets = {
      en5: [iface('169.254.10.1')],
      en0: [iface('192.168.0.20')],
    };
    expect(pickLanIP(nets)).toBe('192.168.0.20');
  });

  it('ignores loopback and IPv6', () => {
    const nets: Nets = {
      lo0: [
        iface('127.0.0.1', true),
        { family: 'IPv6', internal: true, address: '::1' } as unknown as NonNullable<Nets[string]>[number],
      ],
      en0: [iface('192.168.5.5')],
    };
    expect(pickLanIP(nets)).toBe('192.168.5.5');
  });

  it('returns null when only unreachable ranges exist (falls back to localhost upstream)', () => {
    const nets: Nets = {
      utun3: [iface('198.18.1.0')],
      lo0: [iface('127.0.0.1', true)],
    };
    expect(pickLanIP(nets)).toBeNull();
  });

  it('returns a public IPv4 only as a last resort when no private range is present', () => {
    const nets: Nets = {
      eth0: [iface('203.0.113.7')],
    };
    expect(pickLanIP(nets)).toBe('203.0.113.7');
  });

  it.each<[string, Nets, string]>([
    [
      'macOS with OrbStack and a VPN, home router on 172.30',
      {
        en0: [iface('172.30.1.20')],
        utun4: [iface('100.64.1.2')],
        bridge100: [iface('192.168.139.3')],
        bridge101: [iface('192.168.117.0')],
      },
      '172.30.1.20',
    ],
    [
      'Windows with WSL and Hyper-V, office network on 10',
      {
        'vEthernet (Default Switch)': [hyperV('172.20.16.1')],
        'vEthernet (WSL (Hyper-V firewall))': [hyperV('172.28.160.1')],
        // Some have a plain name, and some builds of Windows make them this small.
        'vEthernet (Ethernet 2)': [hyperV('172.18.61.97', '255.255.255.240')],
        이더넷: [iface('10.20.3.44')],
      },
      '10.20.3.44',
    ],
    [
      'Windows whose own address moved to an external Hyper-V switch, office network on 10',
      { 'vEthernet (Default Switch)': [hyperV('172.20.16.1')], 'vEthernet (LAN)': [iface('10.20.3.44')] },
      '10.20.3.44',
    ],
    [
      'Windows with an external Hyper-V switch and a VPN under a plain name',
      { 'Ethernet 3': [iface('10.8.0.6')], 'vEthernet (LAN)': [iface('192.168.0.20')] },
      '192.168.0.20',
    ],
    [
      'Windows with VMware and VirtualBox, office network on 172.16',
      {
        'VMware Network Adapter VMnet8': [iface('192.168.80.1')],
        'VirtualBox Host-Only Network': [iface('192.168.56.1')],
        'Wi-Fi': [iface('172.16.8.9')],
      },
      '172.16.8.9',
    ],
    [
      'Linux with Docker and libvirt, office network on 10',
      {
        docker0: [iface('172.17.0.1')],
        'br-0a1b2c3d4e5f': [iface('172.18.0.1')],
        virbr0: [iface('192.168.122.1')],
        eth0: [iface('10.20.3.44')],
      },
      '10.20.3.44',
    ],
    [
      'Linux with Cloudflare WARP, Incus and k3s, office network on 10',
      {
        CloudflareWARP: [iface('172.16.0.2')],
        incusbr0: [iface('10.5.6.1')],
        'flannel.1': [iface('10.42.0.0')],
        eth0: [iface('10.20.3.44')],
      },
      '10.20.3.44',
    ],
    [
      'Linux with clients of company and private VPNs and Waydroid, home router on 172.30',
      {
        waydroid0: [iface('192.168.240.1')],
        cscotun0: [iface('172.16.9.9')],
        gpd0: [iface('172.16.7.7')],
        nordlynx: [iface('10.5.0.2')],
        wlan0: [iface('172.30.1.20')],
      },
      '172.30.1.20',
    ],
    [
      'Linux whose own network is a bridge',
      { docker0: [iface('172.17.0.1')], br0: [iface('10.20.3.44')] },
      '10.20.3.44',
    ],
    [
      'Linux whose own network is a bridge under the name that Cockpit offers',
      { enp3s0: [iface('10.0.0.5')], virbr0: [iface('192.168.122.1')], bridge0: [iface('192.168.1.5')] },
      '192.168.1.5',
    ],
    [
      'names nobody listed: they stay with the real networks, in the order by range',
      { docker0: [iface('192.168.200.1')], lan7: [iface('10.0.0.5')], 'Office network': [iface('172.16.0.5')] },
      '172.16.0.5',
    ],
  ])('advertises the real network: %s', (_layout, nets, expected) => {
    expect(pickLanIP(nets)).toBe(expected);
  });

  it('advertises a tunnel or a virtual machine only when no real network is left', () => {
    expect(pickLanIP({ lo0: [iface('127.0.0.1', true)], utun4: [iface('10.8.0.2')] })).toBe('10.8.0.2');
    // The real interface got no address from the network, so its link-local one does not count.
    expect(pickLanIP({ en0: [iface('169.254.10.1')], utun4: [iface('10.8.0.2')] })).toBe('10.8.0.2');
    // Among themselves they keep the order by range.
    expect(pickLanIP({ utun4: [iface('10.8.0.2')], bridge100: [iface('192.168.139.3')] })).toBe('192.168.139.3');
  });
});
