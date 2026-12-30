"""Expose the standalone suite presets to the platform worker."""
import sys

from run import main
from suites import sud

if __name__ == "__main__":
    route = {"sud-api": "API测试", "sud-ads": "广告"}.get(sys.argv[1])
    if route:
        sys.argv[1] = "sud"
        if "--group" not in sys.argv:
            for group in sud():
                if group.route[0] == route:
                    sys.argv.extend(["--group", group.id])
    sys.exit(main())
