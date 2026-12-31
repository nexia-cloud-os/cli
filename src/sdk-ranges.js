import semver from 'semver';

function validRanges(policy) {
  let major = 1;
  const stable = v => typeof v === 'string' && semver.valid(v) === v && !semver.prerelease(v);
  return Array.isArray(policy) && policy.length > 0 && policy.length <= 16 && policy.every(pair => {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(stable)) return false;
    const [min, max] = pair;
    if (semver.major(min) <= major || semver.major(min) !== semver.major(max) || semver.gt(min, max)) return false;
    major = semver.major(min);
    return true;
  });
}

export function validSdkRanges(host) {
  return validRanges(host.sdk_ranges) && host.sdk_ranges.at(-1)[1] === host.sdk_version;
}

export function validPhpSdkRanges({ php_sdk, php_sdk_ranges }) {
  // The installed PHP SDK is the base runtime, not necessarily the newest supported major.
  return validRanges(php_sdk_ranges) && semver.valid(php_sdk) === php_sdk
    && php_sdk_ranges.some(([min, max]) => semver.gte(php_sdk, min) && semver.lte(php_sdk, max));
}
