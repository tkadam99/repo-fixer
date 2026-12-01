from src.orders import add_item, item_count, remove_item


def test_add_item_appends_to_a_new_order():
    tea = {"name": "tea", "price": 250, "qty": 2}
    order = {"items": [tea], "coupon": "SAVE"}

    updated = add_item(order, "mug", 800, 1)

    assert updated == {
        "items": [tea, {"name": "mug", "price": 800, "qty": 1}],
        "coupon": "SAVE",
    }
    assert order["items"] == [tea]
    assert updated["items"][0] is not tea


def test_remove_item_keeps_the_other_items():
    order = {
        "items": [
            {"name": "tea", "price": 250, "qty": 2},
            {"name": "mug", "price": 800, "qty": 1},
        ],
        "coupon": None,
    }

    updated = remove_item(order, "tea")

    assert updated == {
        "items": [{"name": "mug", "price": 800, "qty": 1}],
        "coupon": None,
    }
    assert len(order["items"]) == 2


def test_removing_an_absent_item_keeps_the_contents():
    order = {"items": [{"name": "tea", "price": 250, "qty": 2}], "coupon": None}

    assert remove_item(order, "mug") == order


def test_item_count_sums_quantities():
    order = {
        "items": [
            {"name": "tea", "price": 250, "qty": 2},
            {"name": "mug", "price": 800, "qty": 3},
        ],
        "coupon": None,
    }

    assert item_count(order) == 5
