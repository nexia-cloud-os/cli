import semver from 'semver';

export function validSdkRanges(host) {
  const policy = host.sdk_ranges;
  let major = 1;
  const stable = v => typeof v === 'string' && semver.valid(v) === v && !semver.prerelease(v);
  return Array.isArray(policy) && policy.length > 0 && policy.length <= 16 && policy.every(pair => {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(stable)) return false;
    const [min, max] = pair;
    if (semver.major(min) <= major || semver.major(min) !== semver.major(max) || semver.gt(min, max)) return false;
    major = semver.major(min);
    return true;
  }) && policy.at(-1)[1] === host.sdk_version;
}
