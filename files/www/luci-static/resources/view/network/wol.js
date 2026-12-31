'use strict';
'require view';
'require uci';
'require rpc';
'require ui';

var callWake = rpc.declare({
	object: 'luci.wolultra',
	method: 'wake',
	params: ['mac', 'iface']
});

function normalizeMac(s) {
	s = String(s || '').trim().replace(/[-:]/g, '');
	if (!/^[0-9A-Fa-f]{12}$/.test(s))
		return null;
	return s.toUpperCase().match(/.{2}/g).join(':');
}

function notify(msg, type) {
	ui.addNotification(null, E('p', {}, msg), type || 'info');
}

function sendWake(mac) {
	return callWake(mac).then(function(res) {
		if (res && res.ok) {
			var via = (res.sent && res.sent.length) ? ('，广播地址：' + res.sent.join(', ')) : '';
			notify(_('已向 %s 发送网络唤醒包%s').format(mac, via), 'info');
		} else {
			notify(_('唤醒失败：%s').format((res && res.error) || _('未知错误')), 'error');
		}
	}).catch(function(err) {
		notify(_('唤醒失败：%s').format(err), 'error');
	});
}

function saveAll() {
	return uci.save().then(function() {
		return uci.apply();
	});
}

return view.extend({
	load: function() {
		return uci.load('wol');
	},

	render: function() {
		var nameEl = E('input', {
			type: 'text',
			class: 'cbi-input-text',
			placeholder: _('设备名称（如：书房台式机）'),
			style: 'min-width:240px'
		});
		var macEl = E('input', {
			type: 'text',
			class: 'cbi-input-text',
			placeholder: 'AA:BB:CC:DD:EE:FF',
			style: 'min-width:200px'
		});
		var listEl = E('div');

		function clearEl(el) {
			while (el.firstChild)
				el.removeChild(el.firstChild);
		}

		function makeBtn(label, cls, handler) {
			var b = E('button', { type: 'button', class: 'cbi-button ' + cls }, label);
			b.addEventListener('click', handler);
			return b;
		}

		function refresh() {
			clearEl(listEl);
			var secs = uci.sections('wol', 'device').filter(function(s) {
				return !!(s.mac && normalizeMac(s.mac));
			});
			if (!secs.length) {
				listEl.appendChild(E('p', { class: 'cbi-section-descr' }, _('暂无已保存的设备。')));
				return;
			}
			var tbody = E('tbody');
			secs.forEach(function(s) {
				var mac = normalizeMac(s.mac);
				var tr = E('tr', { class: 'tr' }, [
					E('td', { class: 'td', 'data-title': _('名称') }, s.name || '—'),
					E('td', { class: 'td', 'data-title': _('MAC 地址') }, E('code', {}, mac)),
					E('td', { class: 'td', 'data-title': _('操作') }, [
						makeBtn(_('唤醒'), 'cbi-button-action', function() {
							sendWake(mac);
						}),
						' ',
						makeBtn(_('删除'), 'cbi-button-remove', function() {
							uci.remove('wol', s['.name']);
							saveAll().then(refresh).catch(function(e) {
								notify(_('保存失败：%s').format(e), 'error');
							});
						})
					])
				]);
				tbody.appendChild(tr);
			});
			listEl.appendChild(E('table', { class: 'table cbi-section-table' }, [
				E('thead', {}, E('tr', { class: 'tr table-titles' }, [
					E('th', { class: 'th' }, _('名称')),
					E('th', { class: 'th' }, _('MAC 地址')),
					E('th', { class: 'th' }, _('操作'))
				])),
				tbody
			]));
		}

		function addDevice() {
			var mac = normalizeMac(macEl.value);
			if (!mac) {
				notify(_('MAC 地址格式不正确，应为 AA:BB:CC:DD:EE:FF'), 'error');
				return;
			}
			var dup = uci.sections('wol', 'device').filter(function(s) {
				return normalizeMac(s.mac) === mac;
			})[0];
			if (dup) {
				notify(_('该 MAC 已保存：%s').format(dup.name || mac), 'error');
				return;
			}
			var name = nameEl.value.trim();
			var sid = uci.add('wol', 'device');
			uci.set('wol', sid, 'mac', mac);
			if (name)
				uci.set('wol', sid, 'name', name);
			saveAll().then(function() {
				nameEl.value = '';
				macEl.value = '';
				refresh();
				notify(_('已保存：%s').format(name || mac), 'info');
			}).catch(function(e) {
				notify(_('保存失败：%s').format(e), 'error');
			});
		}

		macEl.addEventListener('keydown', function(ev) {
			if (ev.key === 'Enter')
				addDevice();
		});

		refresh();

		return E('div', { class: 'cbi-map', id: 'wol-page' }, [
			E('h2', {}, _('网络唤醒')),
			E('div', { class: 'cbi-map-descr' }, _('向已保存的设备发送 Wake-on-LAN 魔法包（UDP 9 广播）。被唤醒的设备需在 BIOS/网卡中开启“网络唤醒”，并通过网线接入。')),
			E('div', { class: 'cbi-section' }, [
				E('h3', {}, _('已保存的设备')),
				listEl
			]),
			E('div', { class: 'cbi-section' }, [
				E('h3', {}, _('添加设备')),
				E('div', { class: 'cbi-value' }, [
					E('label', { class: 'cbi-value-title' }, _('设备名称')),
					E('div', { class: 'cbi-value-field' }, nameEl)
				]),
				E('div', { class: 'cbi-value' }, [
					E('label', { class: 'cbi-value-title' }, _('MAC 地址')),
					E('div', { class: 'cbi-value-field' }, [
						macEl, ' ',
						makeBtn(_('保存'), 'cbi-button-add', addDevice)
					])
				]),
				E('div', { class: 'cbi-section-descr' }, _('名称用于识别，可留空；支持 AA:BB:CC:DD:EE:FF、AA-BB-CC-DD-EE-FF 或 12 位无分隔写法。保存后重启光猫也不会丢失。'))
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
