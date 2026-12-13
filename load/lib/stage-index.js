export function stageFirstIndexes(vehicleStages) {
  return vehicleStages.map((_, stage) => (stage === 0 ? 0 : vehicleStages[stage - 1]));
}

export function stageDeviceIndex(iteration, vehicles, firstIndex) {
  return (firstIndex + iteration) % vehicles;
}
