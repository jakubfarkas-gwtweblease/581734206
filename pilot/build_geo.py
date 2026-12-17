"""Build rounded post-code bounding circles. Source and license in NOTICE.md."""
import io
import json
import math
from pathlib import Path
import sys
import zipfile


def distance(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    x = math.sin((lat2 - lat1) / 2)**2
    x += math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2)**2
    return 12742 * math.asin(math.sqrt(x))


if __name__ == '__main__':
    data = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
    codes = {}
    for line in data.read('AT.txt').decode().splitlines():
        c = line.split('\t')
        if c[0] == 'AT' and len(c[1]) == 4 and c[1].isdigit() and c[9] and c[10]:
            pos = tuple(map(float, c[9:11]))
            if 46 <= pos[0] <= 50 and 9 <= pos[1] <= 18:
                codes.setdefault(c[1], set()).add(pos)
    if len(codes) < 1500:
        raise ValueError('incomplete postal data')
    result = {}
    for key, points in sorted(codes.items()):
        avg = [round(sum(coords) / len(points), 4) for coords in zip(*points)]
        spread = max(distance(avg, p) for p in points)
        result[key] = [*avg, round(spread + 1.5, 1)]
    Path(__file__).with_name('postcodes.json').write_text(
        json.dumps(result, indent=None, separators=(',\n', ':')).replace(',\n', ',').replace('],', '],\n') + '\n')
