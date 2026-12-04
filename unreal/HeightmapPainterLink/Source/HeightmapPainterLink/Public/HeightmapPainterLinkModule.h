#pragma once

#include "CoreMinimal.h"
#include "Modules/ModuleInterface.h"
#include "HttpRouteHandle.h"

class IHttpRouter;
class ALandscape;
class ALandscapeProxy;
class ULandscapeInfo;
class ULandscapeComponent;
struct FHttpServerRequest;

/**
 * Serves the Heightmap Painter live link on 127.0.0.1 (see unreal/README.md for the protocol):
 * landscapes, World Composition tiles and heights out, heights, paint-layer weights and textures in.
 */
class FHeightmapPainterLinkModule : public IModuleInterface
{
public:
	virtual void StartupModule() override;
	virtual void ShutdownModule() override;

	/** (Re)start or stop serving according to the settings. */
	void ApplySettings();

	/**
	 * A landscape with something loaded: everything that shares one landscape guid. In a World
	 * Composition world that can be the proxies of several tiles, with or without their ALandscape.
	 */
	struct FTarget
	{
		ULandscapeInfo* Info = nullptr;
		/** Null while only streaming proxies are loaded. Edit layers need it. */
		ALandscape* Actor = nullptr;
		/** Any loaded proxy and one of its components, for the scale and the place in the world. */
		ALandscapeProxy* Proxy = nullptr;
		ULandscapeComponent* Component = nullptr;
		/** The landscape guid. */
		FString Id;
		/** What is loaded, in landscape coordinates (vertices, inclusive). */
		int32 MinX = 0, MinY = 0, MaxX = 0, MaxY = 0;

		FString Label() const;
	};

private:
	void Start(int32 InPort);
	void Stop();
	void OnObjectModified(UObject* Object);

	/** Loopback peer, loopback Host header and no browser Origin; otherwise the request is refused. */
	bool IsAllowed(const FHttpServerRequest& Request, FString& OutWhy) const;

	TArray<FTarget> Landscapes() const;
	bool FindLandscape(const FString* Id, FTarget& Out) const;
	uint32 HashHeights(const FTarget& Target) const;

	struct FTrack
	{
		uint32 Hash = 0;
		int32 Revision = 1;
		double LastTouched = -1.0;
		/** When the app last wrote its edit layer. */
		double LastWrite = -10.0;
		bool bHashed = false;
	};

	TSharedPtr<IHttpRouter> Router;
	TArray<FHttpRouteHandle> Routes;
	int32 Port = 0;
	TMap<FString, TArray<uint8>> Blobs;
	TMap<FString, FTrack> Tracks;
	FDelegateHandle ModifiedHandle;
	bool bAnnounced = false;
};
