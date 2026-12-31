'use strict';
'require view';
'require uci';
'require ui';
'require rpc';
'require fs';
'require dom';
'require poll';

const callWirelessDevices = rpc.declare({
  object: 'luci-rpc', method: 'getWirelessDevices', expect: { '': {} }
});
const callAssoc = rpc.declare({
  object: 'iwinfo', method: 'assoclist', params: [ 'device' ], expect: { '': {} }
});
const callHostHints = rpc.declare({
  object: 'luci-rpc', method: 'getHostHints', expect: { '': {} }
});
const callDhcpLeases = rpc.declare({
  object: 'luci-rpc', method: 'getDHCPLeases', expect: { dhcp_leases: [] }
});

const POWER_LEVELS = [
  { value: 'low',    label: '低（节能）', dbm2g: 12, dbm5g: 12 },
  { value: 'medium', label: '中（标准）', dbm2g: 20, dbm5g: 20 },
  { value: 'high',   label: '高（穿墙）', dbm2g: 26, dbm5g: 28 }
];

const ENCRYPTIONS = [
  { value: 'psk2',      label: 'WPA2 个人版' },
  { value: 'sae-mixed', label: 'WPA2/WPA3 混合' },
  { value: 'sae',       label: 'WPA3-SAE' },
  { value: 'none',      label: '无加密' }
];

function radioID(band) {
  const devs = uci.sections('wireless', 'wifi-device');
  for (const d of devs) {
    if (d.band === band || (band === '2g' && d.band === '2.4GHz'))
      return d['.name'];
  }
  return band === '2g' ? 'radio0' : 'radio1';
}

function ifaceID(radio) {
  const ifaces = uci.sections('wireless', 'wifi-iface');
  for (const i of ifaces) {
    if (i.device === radio && i.mode === 'ap' && (!i.network || i.network.indexOf('lan') >= 0))
      return i['.name'];
  }
  return 'default_' + radio;
}

function powerLevelOf(radio) {
  const tx = uci.get('wireless', radio, 'txpower');
  if (tx == null || tx === '')
    return 'high';
  const n = parseInt(tx, 10);
  if (isNaN(n))
    return 'high';
  if (n <= 14)
    return 'low';
  if (n <= 22)
    return 'medium';
  return 'high';
}

function valueRow(title, widget) {
  return E('div', { 'class': 'cbi-value' }, [
    E('label', { 'class': 'cbi-value-title' }, title),
    E('div', { 'class': 'cbi-value-field' }, widget)
  ]);
}

function selectNode(options, selected, attr) {
  const sel = E('select', Object.assign({ 'class': 'cbi-input-select' }, attr || {}));
  for (const o of options)
    sel.appendChild(E('option', { value: o.value, selected: (o.value === selected) ? 'selected' : null }, o.label));
  return sel;
}

function showPasswordCheckbox(input, keyName) {
  const cb = E('input', { type: 'checkbox', 'data-cbi': keyName + '-show' });
  cb.addEventListener('change', function() {
    input.type = cb.checked ? 'text' : 'password';
  });
  return cb;
}
function makeGroup(title, prefix, opts) {
  const enc = uci.get('wireless', opts.iface, 'encryption') || 'none';
  const key = uci.get('wireless', opts.iface, 'key') || '';
  const hidden = uci.get('wireless', opts.iface, 'hidden') === '1';
  const disabled = uci.get('wireless', opts.iface, 'disabled') === '1' ||
    uci.get('wireless', opts.radio, 'disabled') === '1';
  const power = powerLevelOf(opts.radio);

  const ssidInput = E('input', {
    type: 'text', 'class': 'cbi-input-text', maxlength: '32', value: opts.ssid || '',
    'data-cbi': prefix + '-ssid'
  });
  const encSelect = selectNode(ENCRYPTIONS, (enc === 'none' || enc === 'psk2' || enc === 'sae' || enc === 'sae-mixed') ? enc : 'psk2',
    { 'data-cbi': prefix + '-enc' });
  const keyInput = E('input', {
    type: 'password', 'class': 'cbi-input-text', value: key, minlength: '8',
    'data-cbi': prefix + '-key'
  });
  const hiddenInput = E('input', { type: 'checkbox', checked: hidden ? 'checked' : null, 'data-cbi': prefix + '-hidden' });
  const powerSelect = selectNode(POWER_LEVELS.map(p => ({ value: p.value, label: p.label })), power,
    { 'data-cbi': prefix + '-power' });
  const enabledInput = E('input', { type: 'checkbox', checked: disabled ? null : 'checked', 'data-cbi': prefix + '-enabled' });

  function syncKey() {
    keyInput.disabled = (encSelect.value === 'none');
  }
  encSelect.addEventListener('change', syncKey);
  syncKey();

  const body = E('div', { 'class': 'cbi-section' }, [
    E('div', { 'class': 'cbi-section-title' }, title),
    valueRow('开启 Wi-Fi', enabledInput),
    valueRow('Wi-Fi 名称', ssidInput),
    valueRow('加密方式', encSelect),
    valueRow('Wi-Fi 密码', keyInput),
    valueRow('显示密码', showPasswordCheckbox(keyInput, prefix)),
    valueRow('隐藏网络', hiddenInput),
    valueRow('无线功率', powerSelect)
  ]);

  return { node: body, radio: opts.radio, iface: opts.iface, prefix: prefix };
}

function renderClients(hosts, leases, assocList, onBlock, refreshFn, denyRuntime) {
  const hints = {};
  for (const mac in (hosts || {})) {
    const h = hosts[mac];
    if (h && (h.name || h.hostname))
      hints[mac.toLowerCase()] = h.name || h.hostname;
  }
  for (const l of (leases || [])) {
    if (l.macaddr && l.hostname)
      hints[l.macaddr.toLowerCase()] = l.hostname;
    else if (l.mac && l.hostname)
      hints[l.mac.toLowerCase()] = l.hostname;
  }
  try {
    uci.sections('maofan', 'device').forEach(function(s) {
      if (s.mac && s.name)
        hints[s.mac.toLowerCase()] = s.name;
    });
  } catch (e) {}

  const blocked = {};
  try {
    uci.sections('wireless', 'wifi-iface').forEach(function(s) {
      const ml = s.maclist || [];
      for (const m of (Array.isArray(ml) ? ml : String(ml).split(/[\s,]+/)))
        if (m) blocked[String(m).toLowerCase()] = true;
    });
  } catch (e) {}
  for (const m of Object.keys(denyRuntime || {}))
    blocked[String(m).toLowerCase()] = true;

  const rows = [];
  for (const entry of (assocList || [])) {
    for (const st of (entry.results || [])) {
      const mac = (st.mac || '').toLowerCase();
      const signal = st.signal != null ? st.signal + ' dBm' : '-';
      const rxb = (st.rx && st.rx.rate) || st.rx_rate;
      const txb = (st.tx && st.tx.rate) || st.tx_rate;
      const rate = rxb ? Math.round(rxb / 1000) + ' Mbit/s' :
        (txb ? Math.round(txb / 1000) + ' Mbit/s' : '-');
      const isBlocked = !!blocked[mac];
      rows.push(E('tr', { 'class': 'cbi-section-table-row',
        'style': 'border-bottom:1px solid rgba(128,128,128,.15);' }, [
        E('td', { 'style': 'padding:7px 10px;' }, hints[mac] || mac || '-'),
        E('td', { 'style': 'padding:7px 10px;font-family:monospace;' }, mac || '-'),
        E('td', { 'style': 'padding:7px 10px;' }, entry.band + (entry.ssid ? ' · ' + entry.ssid : '')),
        E('td', { 'style': 'padding:7px 10px;' }, signal),
        E('td', { 'style': 'padding:7px 10px;' }, rate),
        E('td', { 'style': 'padding:7px 10px;' },
          E('button', {
            'class': 'cbi-button',
            'style': 'padding:3px 9px;white-space:nowrap;',
            click: function() { onBlock(mac, !isBlocked); }
          }, isBlocked ? '解除拉黑' : '拉黑'))
      ]));
    }
  }

  if (!rows.length)
    rows.push(E('tr', { 'class': 'cbi-section-table-row' }, [
      E('td', { colspan: '6', 'style': 'padding:10px;' }, '暂无已连接设备')
    ]));

  const blkCount = Object.keys(blocked).length;
  const blkRows = [];
  for (const mac of Object.keys(blocked).sort()) {
    blkRows.push(E('tr', { 'class': 'cbi-section-table-row',
      'style': 'border-bottom:1px solid rgba(128,128,128,.15);' }, [
      E('td', { 'style': 'padding:7px 10px;' }, hints[mac] || mac),
      E('td', { 'style': 'padding:7px 10px;font-family:monospace;' }, mac),
      E('td', { 'style': 'padding:7px 10px;' },
        E('button', {
          'class': 'cbi-button',
          'style': 'padding:3px 9px;white-space:nowrap;',
          click: function() { onBlock(mac, false); }
        }, '解除拉黑'))
    ]));
  }
  if (!blkRows.length)
    blkRows.push(E('tr', { 'class': 'cbi-section-table-row' }, [
      E('td', { colspan: '3', 'style': 'padding:10px;' }, '黑名单为空')
    ]));

  return E('div', {}, [
    E('div', { 'class': 'cbi-section' }, [
      E('div', { 'class': 'cbi-section-title' }, '已连接设备'),
      E('table', { 'class': 'cbi-section-table', 'style': 'width:100%;border-collapse:collapse;' }, [
        E('tr', { 'class': 'cbi-section-table-titles' }, [
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '设备名称'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, 'MAC 地址'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '频段'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '信号'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '速率'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '操作')
        ]),
        E('tbody', {}, rows)
      ]),
      E('div', { 'class': 'cbi-section-actions', 'style': 'margin-top:10px;' }, [
        E('button', { 'class': 'cbi-button cbi-button-action', click: refreshFn }, '刷新')
      ])
    ]),
    E('div', { 'class': 'cbi-section', 'style': 'margin-top:14px;' }, [
      E('div', { 'class': 'cbi-section-title' }, '黑名单'),
      E('table', { 'class': 'cbi-section-table', 'style': 'width:100%;border-collapse:collapse;' }, [
        E('tr', { 'class': 'cbi-section-table-titles' }, [
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '设备名称'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, 'MAC 地址'),
          E('th', { 'style': 'padding:7px 10px;text-align:left;' }, '操作')
        ]),
        E('tbody', {}, blkRows)
      ]),
      E('div', { 'class': 'cbi-section-actions', 'style': 'margin-top:10px;' }, [
        E('span', { 'style': 'color:var(--cb-text-2);' }, '黑名单：' + blkCount + ' 台（含即时生效与已保存）')
      ])
    ])
  ]);
}


return view.extend({
  load: function() {
    return Promise.all([ uci.load('wireless'), uci.load('homewifi'), uci.load('firewall'), uci.load('maofan') ])
      .catch(function(e) {
        if (e && e.message && /homewifi/.test(e.message))
          return Promise.all([ uci.load('wireless'), uci.load('firewall') ]);
        throw e;
      });
  },

  render: function() {
    const radio2 = radioID('2g');
    const radio5 = radioID('5g');
    const iface2 = ifaceID(radio2);
    const iface5 = ifaceID(radio5);
    const combine = uci.get('homewifi', 'main', 'combine') !== '0';

    const g2 = makeGroup('2.4 GHz', 'g2', {
      radio: radio2, iface: iface2, ssid: uci.get('wireless', iface2, 'ssid') || 'ZWRT-2G'
    });
    const g5 = makeGroup('5 GHz', 'g5', {
      radio: radio5, iface: iface5, ssid: uci.get('wireless', iface5, 'ssid') || 'ZWRT-5G'
    });
    const gc = makeGroup('Wi-Fi 名称和密码', 'gc', {
      radio: radio2, iface: iface2, ssid: uci.get('wireless', iface2, 'ssid') || 'ZWRT-2G'
    });

    const combineInput = E('input', {
      type: 'checkbox',
      checked: combine ? 'checked' : null,
      'data-cbi': 'combine'
    });

    function applyCombine() {
      const on = combineInput.checked;
      gc.node.style.display = on ? '' : 'none';
      g2.node.style.display = on ? 'none' : '';
      g5.node.style.display = on ? 'none' : '';
    }
    combineInput.addEventListener('change', applyCombine);
    applyCombine();

    const mainSection = E('div', { 'class': 'cbi-section' }, [
      E('div', { 'class': 'cbi-section-title' }, '家庭 Wi-Fi'),
      valueRow('双频合一（智能切换）', combineInput)
    ]);

    const guestEnabled = uci.get('wireless', 'guest_2g', 'disabled') !== '1';
    const guestEnc = uci.get('wireless', 'guest_2g', 'encryption') || 'psk2';
    const guestSsidInput = E('input', {
      type: 'text', 'class': 'cbi-input-text', maxlength: '32',
      value: uci.get('wireless', 'guest_2g', 'ssid') || 'ZWRT-Guest',
      'data-cbi': 'guest-ssid'
    });
    const guestEncSelect = selectNode(ENCRYPTIONS.filter(e => e.value !== 'none'), guestEnc,
      { 'data-cbi': 'guest-enc' });
    const guestKeyInput = E('input', {
      type: 'password', 'class': 'cbi-input-text', minlength: '8',
      value: uci.get('wireless', 'guest_2g', 'key') || '',
      'data-cbi': 'guest-key'
    });
    const guestEnabledInput = E('input', {
      type: 'checkbox', checked: guestEnabled ? 'checked' : null, 'data-cbi': 'guest-enabled'
    });

    let lanRuleId = null;
    for (const s of uci.sections('firewall', 'rule')) {
      if (s.name === 'Allow-Guest-LAN') {
        lanRuleId = s['.name'];
        break;
      }
    }
    const guestLanInput = E('input', {
      type: 'checkbox',
      checked: (lanRuleId && uci.get('firewall', lanRuleId, 'disabled') === '0') ? 'checked' : null,
      'data-cbi': 'guest-lan'
    });
    guestLanInput.disabled = !lanRuleId;

    const guestSection = E('div', { 'class': 'cbi-section' }, [
      E('div', { 'class': 'cbi-section-title' }, '访客网络'),
      valueRow('开启访客网络', guestEnabledInput),
      valueRow('访客 Wi-Fi 名称', guestSsidInput),
      valueRow('加密方式', guestEncSelect),
      valueRow('访客 Wi-Fi 密码', guestKeyInput),
      valueRow('显示密码', showPasswordCheckbox(guestKeyInput, 'guest')),
      valueRow('允许访客访问局域网', guestLanInput)
    ]);

    const saveBtn = E('button', {
      'class': 'cbi-button cbi-button-action important',
      click: L.bind(this.handleSave, this)
    }, '保存并应用');

    this.groups = { g2: g2, g5: g5, gc: gc, combineInput: combineInput,
      radio2: radio2, radio5: radio5, iface2: iface2, iface5: iface5,
      lanRuleId: lanRuleId };
    this.clientsHost = E('div', {}, '正在加载设备列表…');

    const page = E('div', { 'class': 'cbi-map' }, [
      E('h2', { 'class': 'cbi-map-title' }, 'Wi-Fi 设置'),
      mainSection, gc.node, g2.node, g5.node, guestSection,
      E('div', { 'class': 'cbi-section' }, [
        E('div', { 'class': 'cbi-section-actions' }, [ saveBtn ])
      ]),
      this.clientsHost
    ]);

    Promise.resolve().then(L.bind(function() {
      return this.poll().then(L.bind(this.poll_status, this));
    }, this)).catch(function() {});

    return page;
  },

  handleSave: function() {
    const G = this.groups;
    const on = G.combineInput.checked;
    const val = (prefix, name) => {
      const el = document.querySelector('[data-cbi="' + prefix + '-' + name + '"]');
      return el ? el : null;
    };

    const P2 = { low: 12, medium: 20, high: 26 };
    const P5 = { low: 12, medium: 20, high: 28 };

    if (on) {
      const ssid = val('gc', 'ssid');
      const enc = val('gc', 'enc');
      const key = val('gc', 'key');
      const hidden = val('gc', 'hidden');
      const enabled = val('gc', 'enabled');
      const power = val('gc', 'power');
      const ssidVal = ssid ? ssid.value.trim() : '';
      const encVal = enc ? enc.value : 'none';
      if (!ssidVal) {
        ui.addNotification(null, E('p', 'Wi-Fi 名称不能为空'));
        return;
      }
      if (encVal !== 'none' && (!key || key.value.length < 8)) {
        ui.addNotification(null, E('p', 'Wi-Fi 密码至少 8 位'));
        return;
      }
      for (const pair of [ [ G.radio2, G.iface2 ], [ G.radio5, G.iface5 ] ]) {
        const radio = pair[0], iface = pair[1];
        uci.set('wireless', iface, 'ssid', ssidVal);
        uci.set('wireless', iface, 'encryption', encVal);
        if (encVal === 'none')
          uci.unset('wireless', iface, 'key');
        else
          uci.set('wireless', iface, 'key', key.value);
        uci.set('wireless', iface, 'hidden', (hidden && hidden.checked) ? '1' : '0');
        uci.set('wireless', iface, 'disabled', (enabled && enabled.checked) ? '0' : '1');
        uci.set('wireless', radio, 'disabled', (enabled && enabled.checked) ? '0' : '1');
        const lvl = power ? power.value : 'high';
        const dbm = (radio === G.radio2 ? P2 : P5)[lvl];
        uci.set('wireless', radio, 'txpower', String(dbm));
        uci.unset('wireless', iface, '80211k');
        uci.unset('wireless', iface, '80211v');
        uci.unset('wireless', iface, '80211r');
        uci.set('wireless', iface, 'ieee80211k', '1');
        uci.set('wireless', iface, 'bss_transition', '1');
        uci.set('wireless', iface, 'ieee80211r', '1');
      }
      uci.set('homewifi', 'main', 'combine', '1');
    } else {
      const refs = [
        [ G.radio2, G.iface2, 'g2', P2 ],
        [ G.radio5, G.iface5, 'g5', P5 ]
      ];
      for (const r of refs) {
        const ssid = val(r[2], 'ssid');
        const enc = val(r[2], 'enc');
        const key = val(r[2], 'key');
        const hidden = val(r[2], 'hidden');
        const enabled = val(r[2], 'enabled');
        const power = val(r[2], 'power');
        const ssidVal = ssid ? ssid.value.trim() : '';
        const encVal = enc ? enc.value : 'none';
        if (!ssidVal) {
          ui.addNotification(null, E('p', 'Wi-Fi 名称不能为空'));
          return;
        }
        if (encVal !== 'none' && (!key || key.value.length < 8)) {
          ui.addNotification(null, E('p', 'Wi-Fi 密码至少 8 位'));
          return;
        }
        uci.set('wireless', r[1], 'ssid', ssidVal);
        uci.set('wireless', r[1], 'encryption', encVal);
        if (encVal === 'none')
          uci.unset('wireless', r[1], 'key');
        else
          uci.set('wireless', r[1], 'key', key.value);
        uci.set('wireless', r[1], 'hidden', (hidden && hidden.checked) ? '1' : '0');
        uci.set('wireless', r[1], 'disabled', (enabled && enabled.checked) ? '0' : '1');
        uci.set('wireless', r[0], 'disabled', (enabled && enabled.checked) ? '0' : '1');
        const lvl = power ? power.value : 'high';
        uci.set('wireless', r[0], 'txpower', String(r[3][lvl]));
        uci.unset('wireless', r[1], '80211k');
        uci.unset('wireless', r[1], '80211v');
        uci.unset('wireless', r[1], '80211r');
        uci.set('wireless', r[1], 'ieee80211k', '1');
        uci.set('wireless', r[1], 'bss_transition', '1');
        uci.set('wireless', r[1], 'ieee80211r', '1');
      }
      uci.set('homewifi', 'main', 'combine', '0');
    }

    const gEnabled = val('guest', 'enabled');
    const gSsid = val('guest', 'ssid');
    const gEnc = val('guest', 'enc');
    const gKey = val('guest', 'key');
    const gLan = val('guest', 'lan');
    const gOn = !!(gEnabled && gEnabled.checked);
    const gSsidVal = gSsid ? gSsid.value.trim() : '';
    const gEncVal = gEnc ? gEnc.value : 'psk2';
    if (gOn) {
      if (!gSsidVal) {
        ui.addNotification(null, E('p', '访客 Wi-Fi 名称不能为空'));
        return;
      }
      if (!gKey || gKey.value.length < 8) {
        ui.addNotification(null, E('p', '访客 Wi-Fi 密码至少 8 位'));
        return;
      }
    }
    for (const sid of [ 'guest_2g', 'guest_5g' ]) {
      if (!uci.get('wireless', sid))
        continue;
      uci.set('wireless', sid, 'disabled', gOn ? '0' : '1');
      uci.set('wireless', sid, 'ssid', gSsidVal || 'ZWRT-Guest');
      uci.set('wireless', sid, 'encryption', gEncVal);
      uci.set('wireless', sid, 'key', (gKey && gKey.value) ? gKey.value : '');
    }
    if (G.lanRuleId)
      uci.set('firewall', G.lanRuleId, 'disabled', (gLan && gLan.checked) ? '0' : '1');

    ui.addNotification(null, E('p', '正在保存并应用 Wi-Fi 设置…'));
    return uci.save()
      .then(function() {
        ui.changes.apply(false);
      })
      .catch(function(e) {
        ui.addNotification(null, E('p', '保存失败：' + ((e && e.message) ? e.message : e)));
      });
  },

  handleBlock: function(mac, add) {
    const m = String(mac || '').toLowerCase();
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m))
      return;
    ui.addNotification(null, E('p', (add ? '拉黑 ' : '解除拉黑 ') + m + '，即时生效，不重启 Wi-Fi…'));
    return Promise.all([ uci.load('wireless'), callWirelessDevices() ]).then(function(res) {
      const wdevs = res[1] || {};
      const ifnames = [];
      for (const dev in wdevs)
        for (const it of (wdevs[dev].interfaces || []))
          if (it.ifname && (!it.iwinfo || it.iwinfo.mode === 'Master'))
            ifnames.push(it.ifname);

      const verb = add ? 'ADD_MAC' : 'DEL_MAC';
      const chain = ifnames.reduce(function(p, ifname) {
        return p.then(function() {
          return fs.exec('/usr/sbin/hostapd_cli',
            [ '-p', '/var/run/hostapd', '-i', ifname, 'deny_acl', verb, m ]).catch(function() {});
        }).then(function() {
          if (!add)
            return;
          return fs.exec('/usr/sbin/hostapd_cli',
            [ '-p', '/var/run/hostapd', '-i', ifname, 'deauthenticate', m ]).catch(function() {});
        });
      }, Promise.resolve());

      return chain.then(function() {
        const aps = uci.sections('wireless', 'wifi-iface').filter(function(s) {
          return s.mode === 'ap' && s.disabled !== '1';
        });
        const set = {};
        for (const s of aps) {
          const ml = s.maclist || [];
          for (const x of (Array.isArray(ml) ? ml : String(ml).split(/[\s,]+/)))
            if (x) set[String(x).toLowerCase()] = true;
        }
        if (add)
          set[m] = true;
        else
          delete set[m];
        const list = Object.keys(set);
        for (const s of aps) {
          if (list.length) {
            uci.set('wireless', s['.name'], 'macfilter', 'deny');
            uci.set('wireless', s['.name'], 'maclist', list);
          } else {
            uci.unset('wireless', s['.name'], 'macfilter');
            uci.unset('wireless', s['.name'], 'maclist');
          }
        }
        return uci.save();
      });
    }).then(L.bind(function() {
      return this.poll().then(L.bind(this.poll_status, this));
    }, this)).catch(function(e) {
      ui.addNotification(null, E('p', '操作失败：' + ((e && e.message) ? e.message : e)));
    });
  },

  poll_status: function(p) {
    const assocList = [];
    for (const i of (p.ifaces || [])) {
      const r = (p.assocResults || [])[i.idx] || {};
      const list = Array.isArray(r) ? r : (r.results || []);
      assocList.push({ band: i.band, ssid: i.ssid, results: list });
    }
    dom.content(this.clientsHost, renderClients(p.hosts, p.leases, assocList, L.bind(this.handleBlock, this), L.bind(function() {
      return this.poll().then(L.bind(this.poll_status, this));
    }, this), p.deny));
  },

  poll: function() {
    return callWirelessDevices().then(function(wdevs) {
      const ifaces = [];
      for (const dev in (wdevs || {})) {
        const config = wdevs[dev].config || {};
        const cfgBand = (config.band === '5g' || config.band === '5GHz') ? '5 GHz' :
          ((config.band === '6g' || config.band === '6GHz') ? '6 GHz' : '2.4 GHz');
        for (const it of (wdevs[dev].interfaces || [])) {
          if (!it.ifname)
            continue;
          const iw = it.iwinfo || {};
          if (iw.mode && iw.mode !== 'Master')
            continue;
          const b = iw.frequency >= 5900 ? '6 GHz' : (iw.frequency >= 5000 ? '5 GHz' : cfgBand);
          ifaces.push({ idx: ifaces.length, ifname: it.ifname, band: b, ssid: iw.ssid || null });
        }
      }
      return Promise.all([ callHostHints(), callDhcpLeases(), uci.load('maofan'), uci.load('wireless') ])
        .then(function(base) {
          const assocTasks = ifaces.map(function(i) {
            return callAssoc(i.ifname).catch(function() { return { results: [] }; });
          });
          const denyTasks = ifaces.map(function(i) {
            return fs.exec('/usr/sbin/hostapd_cli',
              [ '-p', '/var/run/hostapd', '-i', i.ifname, 'deny_acl', 'SHOW' ])
              .catch(function() { return { stdout: '' }; });
          });
          return Promise.all([ Promise.all(assocTasks), Promise.all(denyTasks) ]).then(function(rest) {
            const deny = {};
            for (let k = 0; k < ifaces.length; k++) {
              const out = (rest[1][k] && rest[1][k].stdout) || '';
              for (const line of String(out).split('\n')) {
                const mm = line.trim().match(/^([0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2})\b/i);
                if (mm)
                  deny[mm[1].toLowerCase()] = true;
              }
            }
            return { wdevs: wdevs, hosts: base[0], leases: base[1], ifaces: ifaces,
              assocResults: rest[0], deny: deny };
          });
        });
    });
  }
});
