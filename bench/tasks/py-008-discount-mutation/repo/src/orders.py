from typing import TypedDict


class Item(TypedDict):
    name: str
    price: int
    qty: int


class Order(TypedDict):
    items: list[Item]
    coupon: str | None


def add_item(
    order: Order,
    name: str,
    price: int,
    qty: int,
) -> Order:
    items = [item.copy() for item in order["items"]]
    items.append({
        "name": name,
        "price": price,
        "qty": qty,
    })
    return {**order, "items": items}


def remove_item(order: Order, name: str) -> Order:
    items = [
        item.copy()
        for item in order["items"]
        if item["name"] != name
    ]
    return {**order, "items": items}


def item_count(order: Order) -> int:
    return sum(
        item["qty"]
        for item in order["items"]
    )
