# where2wind.com

Find places around you (or anywhere) in Switzerlan that match your desired wind conditions.
- For all Paragliders 
- Wind- and Kite surfers 
- Drone enthusiasts 
- and anyone else intreseted in wind conditions  

where2wind is a website that lets you search for locations by wind instead of looking up the wind for a location. 
It is a school project for the course "Geoinformations Systeme" at FHGR.

[where2wind.com](where2wind.com)

## Features

- Search for places by desired wind conditions in a certain area
- Show matching places on a map
- Show wind details for a selected place

Optional if we have time:
- Choose if it has to be on water or not. [because](https://www.youtube.com/watch?v=2s4slliAtQU)
- show map with wind Vectorfield. 
- get forecast for next day planning.
- Top 10 windiest/calmest places in Switzerland

## How it works

The user defines following parameters:  
- Wind speed (from to)
- Wind direction (form to)
- Location to look for 
- Radius around said location.
- Height above ground.

Results are shown on the map.
- recomend places around desired area.
- get rich


## Architecture

```mermaid
flowchart TD
    subgraph client["Browser"]
        ui["Search form + Leaflet map<br/>HTML, CSS, JavaScript"]
    end

    subgraph vps["VPS"]
        proxy["Reverse proxy<br/>HTTPS"]
        subgraph docker["Docker container"]
            api["FastAPI<br/>main.py"]
            static["Static files<br/>app/static"]
            search["Search and scoring<br/>search.py"]
            wind["Wind data + cache<br/>wind.py"]
        end
    end

    subgraph external["External services"]
        meteo["Open-Meteo API"]
        osm["OpenStreetMap tiles"]
    end

    subgraph deploy["GitHub"]
        pr["Pull request"] --> ci["CI: Ruff + pytest"]
        ci --> main["main branch"]
    end

    ui -->|"location, wind from/to,<br/>direction, radius"| proxy
    proxy --> api
    api --> static
    api --> search
    search --> wind
    wind -->|"forecast request"| meteo
    ui -->|"map images"| osm
    main -->|"pull + rebuild"| docker
    linkStyle default stroke:blue, stroke-width:6px 
```

## Tech stack

- **Frontend:** HTML, CSS, JS 
- **Map library:** Leaflet and OpenStreetMap
- **Backend:** Python with FastAPI
- **Database:** None for now
- **Wind Data:** Open Meteo or Swiss Meteo? 

## Team

- Jay (the noob)
- Flo (super mega developer)
- Johny (Ultra web hosting specialist)


## License

Thanks to OpenStreetMap, SwissMeteo and OpenMeteo.
