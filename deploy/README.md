# Kubernetes deployment

Use a dedicated namespace. The chart reserves the DNS names of the Compose services. Use one release per namespace. Supply external PostgreSQL 16 and Redis 7 with persistence and create a Secret called blinkut-runtime containing DATABASE_URL, REDIS_URL, AUTH_SECRET, INTERNAL_TOKEN and PAYMENT_SECRET. The database role needs schema creation rights. Build the Dockerfile and make its image available to the cluster.

```sh
helm upgrade --install blinkut ./deploy/blinkut --set image=YOUR_REGISTRY/blinkut:2 --wait
kubectl port-forward service/gateway 8000:8000
kubectl port-forward service/ops 8010:8000
```

Run the port forwards in separate terminals. Use --set evalEnabled=true only for evaluation. The migration runs as a pre-install and pre-upgrade Job. Services remain ClusterIP. Give the ops endpoint private access only. Adjust replica counts in values.yaml with the database connection budget in mind. The dashboard samples a single endpoint per service per scrape and assumes one replica for meaningful deltas. The local performance report covers Compose only.
