/**
 * Phase 1 smoke test: verifies nodejs-polars installs and runs a lazy
 * filter/groupBy/agg/collect pipeline locally. Exits non-zero on failure.
 */
import pl from "nodejs-polars";

const df = pl.DataFrame({
  category: ["fruit", "fruit", "veg", "veg", "fruit"],
  item: ["apple", "pear", "carrot", "leek", "banana"],
  price: [1.2, 0.9, 0.5, 0.7, 0.6],
  quantity: [10, 4, 20, 3, 12],
});

const result = await df
  .lazy()
  .filter(pl.col("quantity").gt(3))
  .groupBy("category")
  .agg(pl.col("price").sum().alias("total_price"), pl.col("item").count().alias("n"))
  .sort("category")
  .collect();

console.log(result.toString());

const records = result.toRecords() as unknown[];
if (records.length !== 2) {
  console.error(`Expected 2 rows, got ${records.length}`);
  process.exit(1);
}

console.log("nodejs-polars smoke test OK");
