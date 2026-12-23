let chest = {};
const inventories = new Map();

function nearChest(player) {
  const [x, y, z] = GetEntityCoords(GetPlayerPed(player));
  // One metre of slack: the server sees the player slightly later than the client does.
  return Math.hypot(x - CHEST.x, y - CHEST.y, z - CHEST.z) <= CHEST.reach + 1;
}

onNet("loot-chest:open", () => {
  const player = source;
  if (nearChest(player)) emitNet("loot-chest:show", player, chest);
});

onNet("loot-chest:take", () => {
  const player = source;
  if (!nearChest(player)) return;
  const items = inventories.get(player) ?? {};
  for (const [item, count] of Object.entries(chest)) items[item] = (items[item] ?? 0) + count;
  inventories.set(player, items);
  chest = {};
  emitNet("loot-chest:hide", player);
});

on("playerDropped", () => inventories.delete(source));

exports("fill", (items) => {
  chest = { ...items };
});
exports("contents", () => chest);
exports("getItems", (player) => inventories.get(player) ?? {});
exports("reset", (player) => {
  chest = {};
  inventories.delete(player);
  emitNet("loot-chest:hide", player);
});
