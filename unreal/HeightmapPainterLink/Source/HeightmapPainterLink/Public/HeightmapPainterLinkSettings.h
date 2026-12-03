#pragma once

#include "CoreMinimal.h"
#include "Engine/DeveloperSettings.h"
#include "HeightmapPainterLinkSettings.generated.h"

/** Editor Preferences → Plugins → Heightmap Painter Link. */
UCLASS(config = EditorPerProjectUserSettings, meta = (DisplayName = "Heightmap Painter Link"))
class UHeightmapPainterLinkSettings : public UDeveloperSettings
{
	GENERATED_BODY()

public:
	/** Serve the live link while the editor runs. */
	UPROPERTY(config, EditAnywhere, Category = "Live link")
	bool bEnabled = true;

	/** Port on 127.0.0.1. Must match the port in the Heightmap Painter app. */
	UPROPERTY(config, EditAnywhere, Category = "Live link", meta = (ClampMin = "1024", ClampMax = "65535"))
	int32 Port = 30090;

	virtual FName GetContainerName() const override { return TEXT("Editor"); }
	virtual FName GetCategoryName() const override { return TEXT("Plugins"); }

#if WITH_EDITOR
	virtual void PostEditChangeProperty(FPropertyChangedEvent& Event) override;
#endif
};
