"""出击舰队实时血量：GUI 总览页依赖的上下文字段。"""

from __future__ import annotations

from unittest.mock import MagicMock

from autowsgr.context import GameContext
from autowsgr.context.ship import Ship
from autowsgr.types import ShipDamageState


def _ctx() -> GameContext:
    return GameContext(ctrl=MagicMock(), config=MagicMock(), ocr=None)


def test_active_fleet_starts_unknown() -> None:
    ctx = _ctx()
    assert ctx.active_fleet_id is None
    assert ctx.active_fleet_updated_at == 0.0


def test_sync_before_combat_marks_active_fleet() -> None:
    ctx = _ctx()
    ctx.sync_before_combat(2, [Ship(name='胡德', level=110), Ship(name='', level=90)])

    assert ctx.active_fleet_id == 2
    assert ctx.active_fleet_updated_at > 0
    assert [s.name for s in ctx.fleet(2).ships] == ['胡德', '']


def test_update_active_fleet_damage_per_battle() -> None:
    ctx = _ctx()
    ctx.sync_before_combat(1, [Ship(name='胡德'), Ship(name='扶桑'), Ship(name='山城')])
    before = ctx.active_fleet_updated_at

    ctx.update_active_fleet_damage(
        [
            ShipDamageState.NORMAL,
            ShipDamageState.MODERATE,
            ShipDamageState.SEVERE,
            ShipDamageState.NO_SHIP,
            ShipDamageState.NO_SHIP,
            ShipDamageState.NO_SHIP,
        ]
    )

    assert ctx.fleet(1).damage_states == [
        ShipDamageState.NORMAL,
        ShipDamageState.MODERATE,
        ShipDamageState.SEVERE,
    ]
    assert ctx.active_fleet_updated_at >= before


def test_update_active_fleet_damage_without_sortie_is_noop() -> None:
    ctx = _ctx()
    ctx.update_active_fleet_damage([ShipDamageState.SEVERE] * 6)
    assert all(not fleet.ships for fleet in ctx.fleets)
    assert ctx.active_fleet_updated_at == 0.0
