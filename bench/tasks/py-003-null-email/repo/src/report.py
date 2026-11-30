from collections.abc import Iterable, Mapping


def summarize(records: Iterable[Mapping[str, str]]) -> dict:
    total = 0
    with_email = 0
    cities = set()
    for record in records:
        total += 1
        if record.get("email"):
            with_email += 1
        city = record.get("city", "")
        if city:
            cities.add(city)
    return {"total": total, "with_email": with_email, "cities": sorted(cities)}
