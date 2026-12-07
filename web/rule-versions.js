export function ruleVersionState(version, selectedArtifact) {
  if (!version.active) return '历史归档';
  return version.artifact_version === selectedArtifact ? '当前生效' : '并行生效';
}

export function ruleVersionHistoryLabel(alternatives) {
  return `${alternatives.some(version => version.active) ? '其他生效与历史版本' : '历史版本'}（${alternatives.length}）`;
}
