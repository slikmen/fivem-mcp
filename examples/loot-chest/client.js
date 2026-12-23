const INTERACT = 38; // E

setTick(() => {
  const [x, y, z] = GetEntityCoords(PlayerPedId());
  const distance = Math.hypot(x - CHEST.x, y - CHEST.y, z - CHEST.z);
  if (distance > 20) return;
  // biome-ignore format: one native call, its arguments are positional
  DrawMarker(1, CHEST.x, CHEST.y, CHEST.z - 1, 0, 0, 0, 0, 0, 0, 1, 1, 0.5, 255, 190, 0, 160, false, false, 2, false, null, null, false);
  if (distance <= CHEST.reach && IsControlJustPressed(0, INTERACT)) emitNet("loot-chest:open");
});

onNet("loot-chest:show", (items) => {
  SetNuiFocus(true, true);
  SendNUIMessage({ show: true, items });
});

function hide() {
  SetNuiFocus(false, false);
  SendNUIMessage({ show: false });
}
onNet("loot-chest:hide", hide);

RegisterNuiCallback("take", (_data, reply) => {
  emitNet("loot-chest:take");
  reply({});
});
RegisterNuiCallback("close", (_data, reply) => {
  hide();
  reply({});
});
